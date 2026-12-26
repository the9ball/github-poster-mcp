// github-poster-mcp: 投稿専用 MCP Worker (PoC)
// エージェントは Bearer トークンで認証し、MCP tools/call 経由で GitHub への
// コメント投稿だけを依頼する。GitHub App の秘密鍵は Worker の secret にのみ置く。
//
// PoC スコープ: App 1 つ (Muse) / ツール 1 本 (github_post_comment) /
// 対象リポジトリは env.ALLOWED_REPOS (カンマ区切り) の allowlist 制。

const TOKEN_CACHE = { token: null, expiresAt: 0 };

// ---- PKCS#1 (BEGIN RSA PRIVATE KEY) -> PKCS#8 DER 変換 ----
// WebCrypto の importKey は PKCS#8 を要求するが、GitHub App の秘密鍵は
// PKCS#1 形式で配布されるため、ASN.1 ヘッダを被せて変換する。
function pkcs1ToPkcs8Der(pkcs1Der) {
  const prefix = new Uint8Array([
    0x30, 0x82, 0, 0, // SEQUENCE, length は後で埋める
    0x02, 0x01, 0x00, // INTEGER 0 (version)
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00, // AlgorithmIdentifier rsaEncryption + NULL
    0x04, 0x82, 0, 0, // OCTET STRING, length は後で埋める
  ]);
  const totalLen = prefix.length + pkcs1Der.length;
  const out = new Uint8Array(totalLen);
  out.set(prefix, 0);
  out.set(pkcs1Der, prefix.length);
  const seqLen = totalLen - 4;
  out[2] = (seqLen >> 8) & 0xff; out[3] = seqLen & 0xff;
  const octLen = pkcs1Der.length;
  out[prefix.length - 2] = (octLen >> 8) & 0xff; out[prefix.length - 1] = octLen & 0xff;
  return out;
}

function pemToDer(pem) {
  const body = pem.replace(/-----BEGIN [^-]+-----/, "").replace(/-----END [^-]+-----/, "").replace(/\s+/g, "");
  const bin = atob(body);
  const der = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);
  return { der, isPkcs1: pem.includes("RSA PRIVATE KEY") };
}

function b64url(data) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signJwt(env) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iss: env.GITHUB_APP_ID, iat: now - 60, exp: now + 540 }));
  const { der, isPkcs1 } = pemToDer(env.GITHUB_APP_PRIVATE_KEY);
  const keyDer = isPkcs1 ? pkcs1ToPkcs8Der(der) : der;
  const key = await crypto.subtle.importKey(
    "pkcs8", keyDer, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]
  );
  const signingInput = `${header}.${payload}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput));
  return `${signingInput}.${b64url(sig)}`;
}

async function getInstallationToken(env) {
  const now = Date.now();
  if (TOKEN_CACHE.token && TOKEN_CACHE.expiresAt - now > 120000) return TOKEN_CACHE.token;
  const jwt = await signJwt(env);
  const headers = { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "User-Agent": "github-poster-mcp" };
  let installationId = env.GITHUB_INSTALLATION_ID;
  if (!installationId) {
    const res = await fetch("https://api.github.com/app/installations", { headers });
    if (!res.ok) throw new Error(`list installations failed: ${res.status}`);
    const list = await res.json();
    if (!Array.isArray(list) || list.length === 0) throw new Error("no installations found for this app");
    installationId = String(list[0].id);
  }
  const res = await fetch(`https://api.github.com/app/installations/${installationId}/access_tokens`, { method: "POST", headers });
  if (!res.ok) throw new Error(`create installation token failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  TOKEN_CACHE.token = data.token;
  TOKEN_CACHE.expiresAt = new Date(data.expires_at).getTime();
  return data.token;
}

// ---- ツール実装 ----
async function toolPostComment(env, args) {
  const allowed = (env.ALLOWED_REPOS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const { repo, number, body, task_id } = args || {};
  if (!allowed.includes(repo)) throw new Error(`repo not in allowlist: ${repo}`);
  if (!Number.isInteger(number) || number <= 0) throw new Error("number must be a positive integer");
  if (typeof body !== "string" || body.length === 0 || body.length > 60000) throw new Error("body must be 1..60000 chars");
  const token = await getInstallationToken(env);
  const res = await fetch(`https://api.github.com/repos/${repo}/issues/${number}/comments`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "github-poster-mcp", "Content-Type": "application/json" },
    body: JSON.stringify({ body }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`github comment failed: ${res.status} ${JSON.stringify(data).slice(0, 300)}`);
  // 監査ログはメタデータのみ (本文は残さない)。KV binding があれば永続化、なければ console。
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "muse", repo, number, comment_id: data.id, url: data.html_url, task_id: task_id || null };
  console.log(JSON.stringify({ audit }));
  if (env.AUDIT) { try { await env.AUDIT.put(`audit:${audit.ts}:${data.id}`, JSON.stringify(audit)); } catch (_) { /* PoC: 失敗しても投稿は成立扱い */ } }
  return { id: data.id, url: data.html_url, user: data.user && data.user.login };
}

const TOOLS = [{
  name: "github_post_comment",
  description: "Post a comment to a GitHub issue or pull request as this agent's GitHub App bot. repo must be in the Worker's allowlist.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      number: { type: "integer", description: "issue or PR number" },
      body: { type: "string", description: "comment body (markdown)" },
      task_id: { type: "string", description: "optional task identifier recorded in the audit log" },
    },
    required: ["repo", "number", "body"],
  },
}];

function jsonRpcResult(id, result) { return { jsonrpc: "2.0", id, result }; }
function jsonRpcError(id, code, message) { return { jsonrpc: "2.0", id, error: { code, message } }; }

async function handleMcp(env, req) {
  const msg = await req.json();
  if (msg.method === "initialize") {
    return jsonRpcResult(msg.id, {
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "github-poster-mcp", version: "0.1.0" },
    });
  }
  if (msg.method === "ping") return jsonRpcResult(msg.id, {});
  if (msg.method && msg.method.startsWith("notifications/")) return null;
  if (msg.method === "tools/list") return jsonRpcResult(msg.id, { tools: TOOLS });
  if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params || {};
    try {
      if (name !== "github_post_comment") throw new Error(`unknown tool: ${name}`);
      const out = await toolPostComment(env, args);
      return jsonRpcResult(msg.id, { content: [{ type: "text", text: JSON.stringify(out) }] });
    } catch (e) {
      return jsonRpcResult(msg.id, { content: [{ type: "text", text: String(e && e.message || e) }], isError: true });
    }
  }
  return jsonRpcError(msg.id, -32601, `method not found: ${msg.method}`);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok", { status: 200 });
    if (url.pathname !== "/mcp" || req.method !== "POST") return new Response("not found", { status: 404 });
    // エージェント認証: Bearer トークン必須 (PoC は単一エージェント。複数化時はトークン→App の対応表にする)
    const auth = req.headers.get("Authorization") || "";
    if (!env.AGENT_TOKEN || auth !== `Bearer ${env.AGENT_TOKEN}`) return new Response("unauthorized", { status: 401 });
    const res = await handleMcp(env, req);
    if (res === null) return new Response(null, { status: 202 });
    return new Response(JSON.stringify(res), { status: 200, headers: { "Content-Type": "application/json" } });
  },
};
