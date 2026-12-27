// github-poster-mcp (dot): 投稿専用 MCP Worker
// ChatGPT (Dot) のカスタム MCP コネクタから OAuth 2.1 で接続し、MCP tools/call
// 経由で GitHub へのコメント投稿と、対応範囲の照会 (読み取り専用) を依頼する。
// 認可サーバーはこの Worker 自身が
// @cloudflare/workers-oauth-provider で担い、上流の本人確認は GitHub OAuth App で
// 行う (許可ログインは env.ALLOWED_GITHUB_LOGINS のみ)。GitHub App の秘密鍵は
// Worker の secret にのみ置く。
//
// 対象リポジトリは env.ALLOWED_REPOS (カンマ区切り) の allowlist 制。
// 認可フロー: GET /authorize (同意画面) -> POST /authorize (GitHub へリダイレクト)
// -> GET /callback (code 交換 + ログイン照合) -> クライアントへ code 発行。
// /mcp は OAuthProvider が発行したアクセストークン必須 (Bearer 併用はしない)。

import OAuthProvider, { AuthorizationError, authorizationErrorRedirect } from "@cloudflare/workers-oauth-provider";

// デプロイ先オリジン。発行トークンの audience はこのオリジンの /mcp に束縛される。
// カスタムドメインへ移す場合はここを変更し、GitHub OAuth App の callback も合わせる。
const WORKER_ORIGIN = "https://github-poster-dot.shaula-756.workers.dev";
const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_URL = "https://api.github.com/user";
const GITHUB_SCOPE = "read:user"; // 本人確認 (login の取得) だけに使う
const POST_SCOPE = "poster:post";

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

async function s256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return b64url(digest);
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
function parseAllowlist(env) {
  return (env.ALLOWED_REPOS || "").split(",").map((s) => s.trim()).filter(Boolean);
}

async function toolPostComment(env, args, props) {
  const allowed = parseAllowlist(env);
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
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", repo, number, comment_id: data.id, url: data.html_url, task_id: task_id || null, oauth_login: (props && props.login) || null };
  console.log(JSON.stringify({ audit }));
  if (env.AUDIT) { try { await env.AUDIT.put(`audit:${audit.ts}:${data.id}`, JSON.stringify(audit)); } catch (_) { /* PoC: 失敗しても投稿は成立扱い */ } }
  return { id: data.id, url: data.html_url, user: data.user && data.user.login };
}

// ---- 対応範囲の照会 (読み取り専用) ----
// 経路選択の前に、対象リポジトリと操作へこの Worker が対応しているかを
// 確認するためのツール。GitHub API は呼ばず、監査ログも書かない
// (副作用なし)。返却値は env の allowlist と TOOLS からその場で導出し、
// 対応範囲をここへ二重に書かない (正本は Worker 側の設定と実装)。
function toolGetCapabilities(env) {
  return {
    agent: env.AGENT_NAME || "dot",
    allowed_repos: parseAllowlist(env),
    tools: TOOLS.map((t) => t.name),
  };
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
}, {
  name: "github_get_capabilities",
  description: "Report what this Worker supports: the agent name, the repositories in the Worker's allowlist, and the names of the tools it exposes. Read-only: takes no arguments, calls no GitHub API, and writes nothing (no audit log). Use it before choosing a route to check that the target repository and operation are supported by this Worker.",
  inputSchema: {
    type: "object",
    properties: {},
  },
}];

function jsonRpcResult(id, result) { return { jsonrpc: "2.0", id, result }; }
function jsonRpcError(id, code, message) { return { jsonrpc: "2.0", id, error: { code, message } }; }

async function handleMcp(env, req, props) {
  const msg = await req.json();
  if (msg.method === "initialize") {
    return jsonRpcResult(msg.id, {
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "github-poster-mcp", version: "0.2.0" },
    });
  }
  if (msg.method === "ping") return jsonRpcResult(msg.id, {});
  if (msg.method && msg.method.startsWith("notifications/")) return null;
  if (msg.method === "tools/list") return jsonRpcResult(msg.id, { tools: TOOLS });
  if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params || {};
    try {
      let out;
      if (name === "github_post_comment") out = await toolPostComment(env, args, props);
      else if (name === "github_get_capabilities") out = toolGetCapabilities(env);
      else throw new Error(`unknown tool: ${name}`);
      return jsonRpcResult(msg.id, { content: [{ type: "text", text: JSON.stringify(out) }] });
    } catch (e) {
      return jsonRpcResult(msg.id, { content: [{ type: "text", text: String(e && e.message || e) }], isError: true });
    }
  }
  return jsonRpcError(msg.id, -32601, `method not found: ${msg.method}`);
}

// /mcp の実処理。ここへ来る時点で OAuthProvider がアクセストークンを検証済みで、
// 認可時に保存した props (GitHub ログイン) が ctx.props で渡る。
const McpApiHandler = {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname !== "/mcp" || req.method !== "POST") return new Response("not found", { status: 404 });
    const res = await handleMcp(env, req, ctx && ctx.props);
    if (res === null) return new Response(null, { status: 202 });
    return new Response(JSON.stringify(res), { status: 200, headers: { "Content-Type": "application/json" } });
  },
};

// ---- GitHub OAuth (上流 IdP) ----

function allowedLogins(env) {
  return (env.ALLOWED_GITHUB_LOGINS || "the9ball").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// 最小限の同意画面。クライアント由来の文字列はすべてエスケープして出す。
function consentPageHtml(details, handle) {
  const scopes = details.scope && details.scope.length ? details.scope : [POST_SCOPE];
  const scopeBoxes = scopes.map((s) =>
    `<label><input type="checkbox" name="scope" value="${escapeHtml(s)}" checked> ${escapeHtml(s)}</label>`
  ).join("<br>");
  const origin = details.clientDomain
    ? `<p>Published by <strong>${escapeHtml(details.clientDomain)}</strong>.</p>`
    : "<p>This app registered itself; its name is not verified.</p>";
  const loopback = details.redirectIsLoopback
    ? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>"
    : "";
  return `<!doctype html>
<meta charset="utf-8">
<title>Authorize ${escapeHtml(details.clientName)}</title>
<h1>Allow ${escapeHtml(details.clientName)} to post GitHub comments as the dot agent?</h1>
${origin}
<p>Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${loopback}
<p>You will be redirected to GitHub to sign in. Only allowlisted GitHub accounts can complete this authorization.</p>
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  ${scopeBoxes}
  <p><button name="decision" value="approve">Sign in with GitHub and allow</button> <button name="decision" value="deny">Deny</button></p>
</form>`;
}

async function handleAuthorizeGet(req, env) {
  const oauth = env.OAUTH_PROVIDER;
  const authRequest = await oauth.parseAuthRequest(req);
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  consent.headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(consentPageHtml(details, consent.handle), { headers: consent.headers });
}

async function handleAuthorizePost(req, env) {
  const oauth = env.OAUTH_PROVIDER;
  const form = await req.formData();
  const handle = String(form.get("handle") || "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(req, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const scope = form.getAll("scope").map(String);
  const approved = await oauth.approveConsent(req, handle, scope.length ? { scope } : {});
  // 上流 (GitHub) 用の PKCE verifier はサーバー側にだけ保持し、GitHub へは challenge だけ送る。
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const { state, headers } = await oauth.beginUpstream(approved.request, { data: { verifier }, headers: approved.headers });
  const gh = new URL(GITHUB_AUTHORIZE_URL);
  gh.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  gh.searchParams.set("redirect_uri", new URL("/callback", req.url).toString());
  gh.searchParams.set("scope", GITHUB_SCOPE);
  gh.searchParams.set("state", state);
  gh.searchParams.set("code_challenge", await s256(verifier));
  gh.searchParams.set("code_challenge_method", "S256");
  headers.set("Location", gh.toString());
  return new Response(null, { status: 302, headers });
}

async function handleCallback(req, env) {
  const oauth = env.OAUTH_PROVIDER;
  const { request: original, data, headers } = await oauth.finishUpstream(req);
  const fail = (code, description) => {
    headers.set("Location", authorizationErrorRedirect(original, code, description));
    return new Response(null, { status: 302, headers });
  };
  const params = new URL(req.url).searchParams;
  if (params.get("error")) return fail("access_denied", "GitHub sign-in was declined or failed");
  const code = params.get("code");
  if (!code) return fail("invalid_request", "missing code from GitHub");
  const { GITHUB_CLIENT_SECRET: clientSecret } = env;
  // クライアント認証は Basic 認証で渡す (GitHub の token エンドポイントが対応)。
  const basic = btoa(`${env.GITHUB_CLIENT_ID}:${clientSecret}`);
  const tokenRes = await fetch(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, Accept: "application/json", "Content-Type": "application/json", "User-Agent": "github-poster-mcp" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      code,
      redirect_uri: new URL("/callback", req.url).toString(),
      code_verifier: data && data.verifier,
    }),
  });
  const tokenData = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenData.access_token) return fail("server_error", "GitHub token exchange failed");
  const userRes = await fetch(GITHUB_USER_URL, {
    headers: { Authorization: `Bearer ${tokenData.access_token}`, Accept: "application/vnd.github+json", "User-Agent": "github-poster-mcp" },
  });
  if (!userRes.ok) return fail("server_error", "GitHub user lookup failed");
  const user = await userRes.json();
  const login = String(user.login || "");
  if (!login || !allowedLogins(env).includes(login.toLowerCase())) {
    return fail("access_denied", "This GitHub account is not on the allowlist");
  }
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: login,
    metadata: {},
    scope: original.scope,
    props: { login },
  });
  headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers });
}

// OAuth エンドポイントと /mcp 以外はここで処理する (/authorize 系と /callback、/health)。
const DefaultHandler = {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok", { status: 200 });
    try {
      if (url.pathname === "/authorize" && req.method === "GET") return await handleAuthorizeGet(req, env);
      if (url.pathname === "/authorize" && req.method === "POST") return await handleAuthorizePost(req, env);
      if (url.pathname === "/callback" && req.method === "GET") return await handleCallback(req, env);
      return new Response("not found", { status: 404 });
    } catch (e) {
      // redirectUri を持つ検証失敗だけクライアントへ返し、それ以外はローカルで表示する。
      if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
      if (e instanceof AuthorizationError) {
        return new Response(e.description || "authorization error", { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
      throw e;
    }
  },
};

export default new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: McpApiHandler,
  defaultHandler: DefaultHandler,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  scopesSupported: [POST_SCOPE, "offline_access"],
  requiredScopes: [POST_SCOPE],
  resourceMetadata: {
    resource: `${WORKER_ORIGIN}/mcp`,
    authorization_servers: [WORKER_ORIGIN],
  },
});
