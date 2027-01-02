// github-poster-mcp (dot): 投稿専用 MCP Worker
// ChatGPT (Dot) のカスタム MCP コネクタから OAuth 2.1 で接続し、MCP tools/call
// 経由で GitHub へのコメント投稿・Issue / PR 作成・コミット作成・ブランチ作成・本文更新・Ready / Draft 切り替え・
// Issue クローズ・コメント編集・PR クローズ・ブランチ削除・ラベル付与 /
// 取り外し・ラベル作成・PR の base 変更・ブランチマージ・ブランチ先端の
// force 更新・PR の bot コメントの折り畳み / 解除と、Issue / PR・コメント・チェック結果・ファイル内容・
// ブランチ先端・Actions の実行状況とジョブログの照会と対応範囲の照会
// (読み取り専用) を依頼する。
// 認可サーバーはこの Worker 自身が
// @cloudflare/workers-oauth-provider で担い、上流の本人確認は GitHub OAuth App で
// 行う (許可ログインは env.ALLOWED_GITHUB_LOGINS のみ)。GitHub App の秘密鍵は
// Worker の secret にのみ置く。
//
// 対象リポジトリは GitHub App のインストール範囲に限定。
// 認可フロー: GET /authorize (同意画面) -> POST /authorize (GitHub へリダイレクト)
// -> GET /callback (code 交換 + ログイン照合) -> クライアントへ code 発行。
// /mcp は OAuthProvider が発行したアクセストークン必須 (Bearer 併用はしない)。

import OAuthProvider, { AuthorizationError, authorizationErrorRedirect } from "@cloudflare/workers-oauth-provider";

// 公開オリジン。発行トークンの audience は、認可したオリジンの /mcp に束縛される。
// 過渡期は workers.dev と独自ドメイン (WAF を通る経路) の両方で受ける。
// 追加・変更するときは GitHub OAuth App の callback URL (<オリジン>/callback) も合わせる。
const WORKERS_DEV_ORIGIN = "https://github-poster-dot.shaula-756.workers.dev";
const CUSTOM_DOMAIN_ORIGIN = "https://the9ball-dot-agent.the9ball.net";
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

async function getInstallationToken(env, budget) {
  const now = Date.now();
  if (TOKEN_CACHE.token && TOKEN_CACHE.expiresAt - now > 120000) {
    if (budget) Object.assign(budget, TOKEN_CACHE);
    return TOKEN_CACHE.token;
  }
  const jwt = await signJwt(env);
  const headers = { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "User-Agent": "github-poster-mcp" };
  let installationId = env.GITHUB_INSTALLATION_ID;
  if (!installationId) {
    const res = budget
      ? await commentFetch(budget, "/app/installations", { method: "GET", headers })
      : await fetch("https://api.github.com/app/installations", { headers });
    if (!res.ok || (budget && res.stop)) throw new Error(`list installations failed: ${res.status ?? "unconfirmed"}`);
    const list = budget ? res.data : await res.json();
    if (!Array.isArray(list) || list.length !== 1) throw new Error("set GITHUB_INSTALLATION_ID unless exactly one installation exists");
    installationId = String(list[0].id);
  }
  if (!/^[1-9][0-9]*$/.test(installationId)) throw new Error("invalid installation ID");
  const tokenPath = `/app/installations/${installationId}/access_tokens`;
  const res = budget ? await commentFetch(budget, tokenPath, { method: "POST", headers })
    : await fetch(`https://api.github.com${tokenPath}`, { method: "POST", headers });
  if (!res.ok || (budget && res.stop)) {
    throw new Error(budget ? "installation token not confirmed" : `create installation token failed: ${res.status} ${await res.text()}`);
  }
  const data = budget ? res.data : await res.json();
  if (budget && (typeof data?.token !== "string" || !data.token || !(new Date(data.expires_at).getTime() - Date.now() > 120000))) {
    throw new Error("installation token not confirmed");
  }
  TOKEN_CACHE.token = data.token;
  TOKEN_CACHE.expiresAt = new Date(data.expires_at).getTime();
  if (budget) Object.assign(budget, TOKEN_CACHE);
  return data.token;
}

// ---- ツール実装 ----
// Never cache membership. Discard incomplete or inconsistent snapshots.
async function installationRepos(env, budget) {
  const token = await getInstallationToken(env, budget);
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "github-poster-mcp" };
  const names = new Map();
  let total;
  for (let page = 1; ; page++) {
    const path = `/installation/repositories?per_page=100&page=${page}`;
    const res = budget ? await commentRequest(budget, path) : await fetch(`https://api.github.com${path}`,
      { method: "GET", headers, redirect: "manual" });
    if (!res.ok || (budget && (res.stop || !res.data))) throw new Error(`list installation repositories failed: ${res.status ?? "unconfirmed"}`);
    const { total_count, repositories } = budget ? res.data : await res.json();
    if (page === 1) total = total_count;
    if (!Number.isSafeInteger(total) || total < 0 || total !== total_count ||
        !Array.isArray(repositories) || repositories.length !== Math.min(100, total - names.size)) {
      throw new Error("inconsistent installation repository list");
    }
    for (const repo of repositories) {
      const name = repo?.full_name;
      if (typeof name !== "string" || !/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/.test(name) || names.has(name.toLowerCase())) {
        throw new Error("invalid installation repository");
      }
      names.set(name.toLowerCase(), name);
    }
    if (names.size === total) return names;
  }
}

async function toolPostComment(env, args, props) {
  const { repo: requestedRepo, number, body, task_id } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  if (!Number.isInteger(number) || number <= 0) throw new Error("number must be a positive integer");
  if (typeof body !== "string" || body.length === 0 || body.length > 60000) throw new Error("body must be 1..60000 chars");
  const data = await githubRequest(env, "POST", `/repos/${repo}/issues/${number}/comments`, { body }, "comment");
  if (!data || !Number.isSafeInteger(data.id) || data.id <= 0 ||
      typeof data.html_url !== "string" || !data.html_url ||
      typeof data.user?.login !== "string" || !data.user.login) {
    throw new Error("github comment: the request was sent but the outcome is unknown (the response did not confirm the created comment); it may already have been applied, so check before retrying");
  }
  // 監査ログはメタデータのみ (本文は残さない)。
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_post_comment", repo, number, comment_id: data.id, url: data.html_url, task_id: task_id || null };
  await writeAudit(env, audit, props, data.id);
  return { id: data.id, url: data.html_url, user: data.user.login };
}

// ---- 本文更新・Ready / Draft 切り替え・Issue クローズ ----
// muse Worker と同じ設計 (.dotfiles Issue #511 の設計条件):
// 本文更新は更新前の内容との照合 (SHA-256) を必須とし、現在の本文に
// 作成時の全 AI 申告フッターがある場合は同一フッターの保持を必須にする。
const FOOTER_MARKER = "<!-- github-poster-mcp:footer -->";

async function requireAllowedRepo(env, requested, budget) {
  // Only fold ASCII input and use GitHub's spelling in requests and audit logs.
  if (typeof requested !== "string" || /[^a-zA-Z0-9_./-]/.test(requested)) {
    throw new Error("repo not in installation");
  }
  const repo = (await installationRepos(env, budget)).get(requested.toLowerCase());
  if (!repo) throw new Error("repo not in installation");
  return repo;
}

function requireShortText(value, name, max) {
  if (typeof value !== "string" || value.length === 0 || value.trim().length === 0 || value.length > max || /[\r\n]/.test(value)) {
    throw new Error(`${name} must be a single-line string of 1..${max} chars`);
  }
}

function requireTitle(title) {
  if (typeof title !== "string" || title.trim().length === 0 || title.length > 256 || /[\r\n]/.test(title)) {
    throw new Error("title must be a single-line string of 1..256 chars");
  }
}

function requireBodyText(body) {
  if (typeof body !== "string" || body.length === 0 || body.length > 60000) throw new Error("body must be 1..60000 chars");
}

// 作成系ツールの必須申告: task_id と、関わったすべての AI の申告
// (実装した AI と、委任先を含む関与した AI の一覧)。欠けた場合は作成を拒否する。
function requireDeclaration(args) {
  const { task_id, implemented_by, involved_ais } = args || {};
  requireShortText(task_id, "task_id", 128);
  requireShortText(implemented_by, "implemented_by", 200);
  if (!Array.isArray(involved_ais) || involved_ais.length === 0 || involved_ais.length > 20) {
    throw new Error("involved_ais must be an array of 1..20 entries");
  }
  for (const ai of involved_ais) requireShortText(ai, "involved_ais entry", 200);
  // 申告の欠落防止: 実装者は関与した AI の一覧に含まれていなければならない。
  // 含まれるかの照合は前後の空白を除いた完全一致とし、道具側で申告を書き換え (補完) はしない。
  if (!involved_ais.some((ai) => ai.trim() === implemented_by.trim())) {
    throw new Error("implemented_by must be included in involved_ais");
  }
  return { task_id, implemented_by, involved_ais };
}

// 作成系ツールが本文末尾へ自動付与する固定書式フッター。
// task_id と申告を機械可読な key: value 行で残す (テストで書式を固定)。
function buildFooter(decl) {
  return [
    "",
    "---",
    "",
    FOOTER_MARKER,
    `task_id: ${decl.task_id}`,
    `Implemented by: ${decl.implemented_by}`,
    `Involved AIs: ${decl.involved_ais.join(", ")}`,
  ].join("\n");
}

function withFooter(body, decl) {
  // Without a blank line, "---" turns the last body line into a heading.
  const full = body.replace(/\s+$/, "") + "\n" + buildFooter(decl);
  if (full.length > 60000) throw new Error("body with footer must be <= 60000 chars");
  return full;
}

function requireNumber(number) {
  if (!Number.isInteger(number) || number <= 0) throw new Error("number must be a positive integer");
}

async function writeAudit(env, audit, props, kvId) {
  const entry = { ...audit, oauth_login: (props && props.login) || null };
  console.log(JSON.stringify({ audit: entry }));
  if (!env.AUDIT) return;
  // 同じミリ秒に同じ ID を記録しても上書きしないよう、操作ごとに一意にする (再試行では同じキー)。
  const key = `audit:${entry.ts}:${kvId}:${crypto.randomUUID()}`;
  const value = JSON.stringify(entry);
  for (let attempt = 1; ; attempt++) {
    try {
      await env.AUDIT.put(key, value);
      return;
    } catch (e) {
      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 200));
        continue;
      }
      // 既存の書き込み結果や一括操作の件別結果をエラーに変えると、二重書き込みを招く。
      // 記録をログに残し、呼び出し元へは結果とあわせて知らせる。
      console.error(JSON.stringify({ audit_persist_failed: ["github_minimize_comments", "github_unminimize_comments"].includes(audit.tool) ? "KV_WRITE_FAILED" : String(e && e.message || e), key, audit: entry }));
      if (env.auditFailures) env.auditFailures.push(key);
      return;
    }
  }
}

// REST 呼び出し (GET / POST / PATCH / DELETE)。書き込み送信後に結果が分からない失敗は
// 「適用済みの可能性があるため再試行前に確認する」旨を含めて返す。
async function githubRequest(env, method, path, payload, what) {
  const token = await getInstallationToken(env);
  const opts = {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "github-poster-mcp" },
  };
  if (payload !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(payload);
  }
  let res, data;
  try {
    res = await fetch(`https://api.github.com${path}`, opts);
    data = await res.json();
  } catch (e) {
    if (method === "GET") throw e;
    throw new Error(`github ${what}: the request was sent but the outcome is unknown (${e.message}); it may already have been applied, so check before retrying`);
  }
  if (!res.ok) {
    const hint = method !== "GET" && res.status >= 500 ? "; it may already have been applied, so check before retrying" : "";
    throw new Error(`github ${what} failed: ${res.status} ${JSON.stringify(data).slice(0, 300)}${hint}`);
  }
  return data;
}

// Issue 作成は muse Worker と同じ必須申告・フッター形式を使う。
async function toolCreateIssue(env, args, props) {
  const { repo: requestedRepo, title, body } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireTitle(title);
  requireBodyText(body);
  const decl = requireDeclaration(args);
  const fullBody = withFooter(body, decl);
  const data = await githubRequest(env, "POST", `/repos/${repo}/issues`, { title, body: fullBody }, "issue creation");
  // 作成済みか分からない応答で成功扱いにすると二重起票の原因になる。
  if (!data || !Number.isSafeInteger(data.id) || data.id <= 0 ||
      !Number.isSafeInteger(data.number) || data.number <= 0 || data.pull_request ||
      data.html_url !== `https://github.com/${repo}/issues/${data.number}` ||
      typeof data.user?.login !== "string" || !data.user.login) {
    throw new Error("github issue creation: the request was sent but the outcome is unknown (the response did not confirm the created issue); it may already have been created, so check before retrying");
  }
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_create_issue", repo, number: data.number, issue_id: data.id, url: data.html_url, task_id: decl.task_id, implemented_by: decl.implemented_by, involved_ais: decl.involved_ais };
  await writeAudit(env, audit, props, data.id);
  return { id: data.id, number: data.number, url: data.html_url, user: data.user.login };
}

async function toolCreatePullRequest(env, args, props) {
  const { repo: requestedRepo, title, body, head, base } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireTitle(title);
  requireBodyText(body);
  requireBranchName(head, "head");
  if (base !== undefined) requireBranchName(base, "base");
  if (head.includes(":") || (base !== undefined && base.includes(":"))) throw new Error("head and base must be branch names in this repository");
  const decl = requireDeclaration(args);
  let baseBranch = base;
  if (!baseBranch) {
    const repoData = await githubRequest(env, "GET", `/repos/${repo}`, undefined, "repo lookup");
    if (!repoData || typeof repoData.default_branch !== "string" || repoData.default_branch.length === 0) throw new Error("could not determine the default branch");
    baseBranch = repoData.default_branch;
  }
  // PR は常に Draft で作成する (draft: true 固定)。Ready な PR の作成はこのツールでは行わない。
  const data = await githubRequest(env, "POST", `/repos/${repo}/pulls`, { title, body: withFooter(body, decl), head, base: baseBranch, draft: true }, "pull request creation");
  if (!data || !Number.isSafeInteger(data.id) || data.id <= 0 ||
      !Number.isSafeInteger(data.number) || data.number <= 0 ||
      data.html_url !== `https://github.com/${repo}/pull/${data.number}` ||
      typeof data.user?.login !== "string" || !data.user.login ||
      data.draft !== true || data.head?.ref !== head || data.base?.ref !== baseBranch ||
      data.head?.repo?.full_name !== repo ||
      data.base?.repo?.full_name !== repo) {
    throw new Error("github pull request creation: the request was sent but the outcome is unknown (the response did not confirm the created draft PR); it may already have been created, so check before retrying");
  }
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_create_pull_request", repo, number: data.number, pr_id: data.id, url: data.html_url, task_id: decl.task_id, implemented_by: decl.implemented_by, involved_ais: decl.involved_ais, head, base: baseBranch };
  await writeAudit(env, audit, props, data.id);
  return { id: data.id, number: data.number, url: data.html_url, user: data.user.login, head: data.head.ref, base: data.base.ref };
}

// ---- コミット用バリデーション ----
// コミットの申告は、Co-Authored-By トレーラーへ転記するため、
// involved_ais の各要素を「名前 <メールアドレス>」の形に限る。
const CO_AUTHOR_FORMAT = /^[^<>]{1,200} <[^<>\s]+@[^<>\s]+>$/;
function requireCommitDeclaration(args) {
  const decl = requireDeclaration(args);
  for (const ai of decl.involved_ais) {
    if (!CO_AUTHOR_FORMAT.test(ai.trim())) {
      throw new Error("involved_ais entries for commits must be in 'Name <email>' form");
    }
  }
  return decl;
}

function hasCoAuthorLine(text) {
  return typeof text === "string" && text.split(/\r?\n/).some((line) => /^co-authored-by\s*:/i.test(line));
}

// author である App bot 本人を指す要素だけを Co-Authored-By から除く。
// 除外は bot の正確な同一性 (名前とメールアドレスの両方が一致) の場合に
// 限る。他の bot の関与は落とさない。
function isAuthorBot(entry, botIdentity) {
  if (!botIdentity) return false;
  const m = entry.trim().match(/^([^<>]+)<([^<>]+)>$/);
  if (!m) return false;
  return m[1].trim() === botIdentity.name && m[2].trim() === botIdentity.email;
}

// コミットメッセージの組み立て: headline + (body) + Co-Authored-By トレーラー。
// トレーラーは申告 (involved_ais) から道具側が生成する (要素は trim して使う)。
function commitMessageParts(headline, body, decl, botIdentity) {
  const trailers = decl.involved_ais
    .map((e) => e.trim())
    .filter((e) => !isAuthorBot(e, botIdentity))
    .map((e) => `Co-Authored-By: ${e}`);
  let fullBody = typeof body === "string" ? body.replace(/\s+$/, "") : "";
  if (trailers.length > 0) fullBody = fullBody ? `${fullBody}\n\n${trailers.join("\n")}` : trailers.join("\n");
  return { headline, body: fullBody };
}

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
// 1 ファイルあたりの上限 (デコード後のバイト数)。createCommitOnBranch で
// 扱える範囲に収め、巨大な内容の送信を入り口で止める。
const MAX_FILE_BYTES = 1024 * 1024;
// GraphQL 送信用に全 additions を再シリアライズする際の負荷を抑える。
// デコード後合計 8 MiB (Base64 では約 10.7 MiB) に制限する。
// すでに JSON パースされた入力自体のサイズ制限ではない。
const MAX_TOTAL_FILE_BYTES = 8 * 1024 * 1024;
function base64DecodedLength(s) {
  const padding = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  return Math.floor(s.length / 4) * 3 - padding;
}
function requireFileChanges(args) {
  const additions = args.additions === undefined ? [] : args.additions;
  const deletions = args.deletions === undefined ? [] : args.deletions;
  if (!Array.isArray(additions) || additions.length > 300) throw new Error("additions must be an array of at most 300 entries");
  if (!Array.isArray(deletions) || deletions.length > 300) throw new Error("deletions must be an array of at most 300 entries");
  if (additions.length === 0 && deletions.length === 0) throw new Error("additions and deletions must not both be empty");
  const seen = new Set();
  let totalFileBytes = 0;
  const normAdditions = additions.map((a, i) => {
    if (!a || typeof a !== "object") throw new Error(`additions[${i}] must be an object with path and contents`);
    requireRepoPath(a.path, `additions[${i}].path`);
    if (typeof a.contents !== "string" || !BASE64_RE.test(a.contents)) throw new Error(`additions[${i}].contents must be base64`);
    const bytes = base64DecodedLength(a.contents);
    if (bytes > MAX_FILE_BYTES) throw new Error(`additions[${i}].contents exceeds the per-file limit of ${MAX_FILE_BYTES} bytes (decoded)`);
    totalFileBytes += bytes;
    if (totalFileBytes > MAX_TOTAL_FILE_BYTES) throw new Error(`additions contents exceed the total limit of ${MAX_TOTAL_FILE_BYTES} bytes (decoded)`);
    // createCommitOnBranch にはモード指定の項目がない。通常ファイル (100644)
    // 以外 (実行権限付きファイルの追加やモード変更) はこの道具では扱わない。
    if (a.mode !== undefined && String(a.mode) !== "100644") {
      throw new Error(`additions[${i}].mode: only regular files (100644) are supported; use the conventional push path for executables and mode changes`);
    }
    if (seen.has(a.path)) throw new Error(`duplicate path: ${a.path}`);
    seen.add(a.path);
    return { path: a.path, contents: a.contents };
  });
  const normDeletions = deletions.map((p, i) => {
    requireRepoPath(p, `deletions[${i}]`);
    if (seen.has(p)) throw new Error(`duplicate path: ${p}`);
    seen.add(p);
    return { path: p };
  });
  return { additions: normAdditions, deletions: normDeletions };
}

const CREATE_COMMIT_MUTATION =
  "mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid url } ref { name } } }";

async function toolCreateCommit(env, args, props) {
  const { repo: requestedRepo, branch, message_headline, message_body, expected_head_oid } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireBranchName(branch, "branch");
  requireShortText(message_headline, "message_headline", 255);
  if (message_body !== undefined && (typeof message_body !== "string" || message_body.length > 60000)) {
    throw new Error("message_body must be a string of at most 60000 chars");
  }
  // Co-Authored-By は申告から道具側が生成する。呼び出し側がメッセージに
  // 書いた同種の行は、申告との食い違いを防ぐため拒否する。
  if (hasCoAuthorLine(message_headline) || hasCoAuthorLine(message_body)) {
    throw new Error("message must not contain Co-Authored-By lines; they are generated from involved_ais");
  }
  if (typeof expected_head_oid !== "string" || !/^[0-9a-fA-F]{40}$/.test(expected_head_oid)) {
    throw new Error("expected_head_oid must be a 40-char hex commit OID");
  }
  const decl = requireCommitDeclaration(args);
  const changes = requireFileChanges(args || {});
  const repoData = await githubRequest(env, "GET", `/repos/${repo}`, undefined, "repo lookup");
  if (!repoData || typeof repoData.default_branch !== "string" || repoData.default_branch.length === 0) throw new Error("could not determine the default branch");
  if (branch === repoData.default_branch) throw new Error("commits to the default branch are not allowed; use a working branch");
  const botIdentity = await getBotIdentity(env);
  const message = commitMessageParts(message_headline, message_body, decl, botIdentity);
  const variables = {
    input: {
      // CreateCommitOnBranchInput の形: repositoryNameWithOwner は
      // branch (CommittableBranch) の中に入れる (公式スキーマどおり)。
      branch: { repositoryNameWithOwner: repo, branchName: branch },
      expectedHeadOid: expected_head_oid.toLowerCase(),
      message,
      fileChanges: changes,
    },
  };
  const data = await graphqlToGitHub(env, CREATE_COMMIT_MUTATION, variables, "commit creation");
  const commit = data && data.createCommitOnBranch && data.createCommitOnBranch.commit;
  // 返却された OID がコミット OID の形式 (40 桁の 16 進文字列) であること
  // まで検証する。欠落や形式不正の応答は、作成されたかどうか判断できない
  // ため、結果不明として扱う (成功扱いにはしない)。
  if (!commit || typeof commit.oid !== "string" || !/^[0-9a-fA-F]{40}$/.test(commit.oid) ||
      typeof commit.url !== "string" || commit.url !== `https://github.com/${repo}/commit/${commit.oid}` ||
      data.createCommitOnBranch.ref?.name !== branch) throw new Error("github commit creation: the request was sent but the outcome is unknown (the response did not include a valid commit oid and matching ref/url); it may already have been created, so check before retrying");
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_create_commit", repo, branch, commit_oid: commit.oid, url: commit.url, task_id: decl.task_id, implemented_by: decl.implemented_by, involved_ais: decl.involved_ais, expected_head_oid };
  await writeAudit(env, audit, props, commit.oid);
  return { oid: commit.oid, url: commit.url, branch };
}

async function toolCreateBranch(env, args, props) {
  const { repo: requestedRepo, branch, from_ref } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireBranchName(branch, "branch");
  requireShortText(args && args.task_id, "task_id", 128);
  let sha;
  if (typeof from_ref === "string" && /^[0-9a-fA-F]{40}$/.test(from_ref)) {
    sha = from_ref.toLowerCase();
  } else {
    requireBranchName(from_ref, "from_ref");
    sha = await getRefShaOrNull(env, repo, from_ref);
    if (!sha) throw new Error(`from_ref branch not found: ${from_ref}`);
    sha = sha.toLowerCase();
  }
  const repoData = await githubRequest(env, "GET", `/repos/${repo}`, undefined, "repo lookup");
  if (!repoData || typeof repoData.default_branch !== "string" || repoData.default_branch.length === 0) throw new Error("could not determine the default branch");
  if (branch === repoData.default_branch) throw new Error("branch must not be the default branch");
  const existing = await getRefShaOrNull(env, repo, branch);
  if (existing) throw new Error(`branch already exists: ${branch}`);
  const data = await githubRequest(env, "POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha }, "branch creation");
  // 応答の ref と SHA が要求と一致することを確かめる。一致しない応答
  // (SHA を欠いた 201 {} 等) は、作成されたかどうか判断できないため、
  // 要求した SHA で補って成功扱いにせず、結果不明として扱う
  // (github_create_commit の返却 OID 検証と同じ方針)。監査ログにも残さない。
  if (!data || data.ref !== `refs/heads/${branch}` || !data.object || typeof data.object.sha !== "string" || !/^[0-9a-fA-F]{40}$/.test(data.object.sha) || data.object.sha.toLowerCase() !== sha) {
    throw new Error("github branch creation: the request was sent but the outcome is unknown (the response did not confirm the requested ref and sha); it may already have been created, so check before retrying");
  }
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_create_branch", repo, branch, sha, from_ref, task_id: args.task_id };
  await writeAudit(env, audit, props, sha);
  return { branch, sha, ref: data.ref };
}

// ---- App bot のログイン名 (コメント編集とコミット申告の本人確認に使う) ----
// GET /app は App JWT で取得する (muse Worker の getBotIdentity と同じ経路)。
const BOT_LOGIN_CACHE = { login: null };
async function getBotLogin(env) {
  if (BOT_LOGIN_CACHE.login) return BOT_LOGIN_CACHE.login;
  const jwt = await signJwt(env);
  const res = await fetch("https://api.github.com/app", {
    headers: { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "User-Agent": "github-poster-mcp" },
  });
  if (!res.ok) throw new Error(`app lookup failed: ${res.status}`);
  const app = await res.json();
  if (!app || typeof app.slug !== "string" || app.slug.length === 0) throw new Error("could not determine the app slug");
  BOT_LOGIN_CACHE.login = `${app.slug}[bot]`;
  return BOT_LOGIN_CACHE.login;
}

// Co-Authored-By から除くのは author bot 本人だけ。GET /app は既存の
// App JWT による getBotLogin を再利用し、GET /users は installation token。
const BOT_IDENTITY_CACHE = { identity: null };
async function getBotIdentity(env) {
  if (BOT_IDENTITY_CACHE.identity) return BOT_IDENTITY_CACHE.identity;
  const login = await getBotLogin(env);
  const user = await githubRequest(env, "GET", `/users/${encodeURIComponent(login)}`, undefined, "bot user lookup");
  if (!user || !Number.isSafeInteger(user.id) || user.id <= 0 || user.login !== login) {
    throw new Error("could not determine the bot user id");
  }
  BOT_IDENTITY_CACHE.identity = { name: login, email: `${user.id}+${login}@users.noreply.github.com` };
  return BOT_IDENTITY_CACHE.identity;
}

// ブランチの現在の先端 SHA を返す。ブランチがなければ null
// (muse Worker の getRefShaOrNull と同一)。
// 「不在」と言えるのは、対象 ref そのものへの 404 のときだけとする。
// 200 の応答は、対象 ref と正しい形式のコミット OID を含むことを厳格に
// 確認する。形式が不正な 200 ({} 等) や通信失敗は、ref の状態が分からない
// ため結果不明として投げる (不在と取り違えて、削除の成功などを誤って
// 確定させないため)。
async function getRefShaOrNull(env, repo, branch) {
  const token = await getInstallationToken(env);
  // ブランチ名は URL のパスに埋めるため、セグメントごとにエンコードする。
  const encodedBranch = branch.split("/").map(encodeURIComponent).join("/");
  let res;
  try {
    res = await fetch(`https://api.github.com/repos/${repo}/git/ref/heads/${encodedBranch}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "github-poster-mcp" },
    });
  } catch (e) {
    throw new Error(`github ref lookup: the request failed (${e.message}); the ref state is unknown, so check before retrying`);
  }
  if (res.status === 404) return null;
  let data;
  try {
    data = await res.json();
  } catch (e) {
    throw new Error("github ref lookup: the response could not be read; the ref state is unknown, so check before retrying");
  }
  if (!res.ok) throw new Error(`github ref lookup failed: ${res.status} ${JSON.stringify(data).slice(0, 300)}`);
  if (!data || data.ref !== `refs/heads/${branch}` || !data.object || typeof data.object.sha !== "string" || !/^[0-9a-fA-F]{40}$/.test(data.object.sha)) {
    throw new Error("github ref lookup: the response did not confirm the requested ref and a valid commit oid; the ref state is unknown, so check before retrying");
  }
  return data.object.sha;
}

// GraphQL 呼び出し (Ready / Draft 切り替え用)。確定した拒否と結果不明の
// 区別は muse Worker と同一の分類に揃える:
// - data キー自体がない errors 応答は、実行前に拒否された (検証エラー等)
//   確定した失敗として扱う。GraphQL 仕様上、実行前エラーは data を伴わない。
// - data が null で errors がある場合と、data の各フィールドがすべて
//   null で errors がある応答は、副作用が無かったことを証明できないため
//   原則として結果不明として扱う。例外は errors のすべてが STALE_DATA
//   (前提条件の不一致) の場合だけで、そのときは拒否された確定した失敗
//   として扱う。
// - data と errors が同時にある場合でも、mutation の結果が返っていれば
//   成立しており、呼び出し側の検証に委ねる。
async function graphqlToGitHub(env, query, variables, what) {
  const token = await getInstallationToken(env);
  let res, data;
  try {
    res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "github-poster-mcp", "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    data = await res.json();
  } catch (e) {
    throw new Error(`github ${what}: the request was sent but the outcome is unknown (${e.message}); it may already have been applied, so check before retrying`);
  }
  if (!res.ok) {
    const hint = res.status >= 500 ? "; it may already have been applied, so check before retrying" : "";
    throw new Error(`github ${what} failed: ${res.status} ${JSON.stringify(data).slice(0, 300)}${hint}`);
  }
  const errors = data && Array.isArray(data.errors) && data.errors.length > 0 ? data.errors : null;
  const payload = data && typeof data === "object" && "data" in data ? data.data : undefined;
  if (errors) {
    const messages = errors.map((e) => e.message).join("; ").slice(0, 300);
    if (payload === undefined) {
      throw new Error(`github ${what} failed: ${messages}`);
    }
    if (payload === null) {
      throw new Error(`github ${what}: the request was sent but the outcome is unknown (${messages}); it may already have been applied, so check before retrying`);
    }
    if (typeof payload === "object" && Object.values(payload).every((v) => v === null)) {
      // data の各フィールドがすべて null で errors がある応答。STALE_DATA
      // のみで構成される場合だけ前提条件で拒否された確定した失敗とし、
      // それ以外は結果不明に倒す (上のコメント参照)。
      const definite = errors.every((e) => e && (e.type === "STALE_DATA" || (e.extensions && e.extensions.code === "STALE_DATA")));
      if (definite) {
        throw new Error(`github ${what} failed: ${messages}`);
      }
      throw new Error(`github ${what}: the request was sent but the outcome is unknown (${messages}); it may already have been applied, so check before retrying`);
    }
    return payload;
  }
  if (payload === undefined || payload === null) {
    throw new Error(`github ${what}: the request was sent but the outcome is unknown (the response had no data); it may already have been applied, so check before retrying`);
  }
  return payload;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function requireSha256(value, name) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(`${name} must be a lowercase SHA-256 hex string (64 chars)`);
  }
}

// 申告フッターブロックを取り出す。認識の規則は muse Worker と同一:
// - 改行コードの違い (CRLF / CR) と各行の末尾の空白は吸収する。
// - 作成ツールが付与する固定書式の 6 行ブロック (区切り線、空行、
//   マーカー、task_id / Implemented by / Involved AIs の各行) を、
//   末尾に限らず本文中で最後に現れる位置から探す。フッターの後ろ
//   に追記がある本文でも認識し、本文がフッターだけの場合もブロッ
//   クとして認識する。
// - マーカーの行があるのにブロックとして認識できない場合は、
//   保護が黙って外れるのを防ぐため、null ではなくエラーを投げる
//   (fail-closed。本文更新は拒否される)。マーカーの行の判定では
//   前後の空白と行頭の引用記号 (>) を取り除くため、字下げや引用
//   が付いたマーカーの行も fail-closed の対象になる (ブロック
//   自体の認識は厳密な 6 行一致のまま)。
// - 本文の途中でマーカーに触れているだけ (マーカーが行の一部と
//   して現れる場合) ではフッターとはみなさない。
// フッターがない本文では null を返す。戻り値のブロックは改行を
// LF にそろえた形で、現在の本文と新しい本文の照合に使う。
// マーカーの行かどうかの判定用に、前後の空白と行頭の引用記号 (>)
// を取り除く (muse Worker の markerLineText と同一)。fail-closed
// の判定では、この正規化を通した行がマーカーそのものと一致する
// かを見る。行の一部としてマーカーに触れているだけの行は対象外。
function markerLineText(line) {
  let s = line.trim();
  while (s.startsWith(">")) s = s.slice(1).trim();
  return s;
}

function extractDeclarationFooter(body) {
  if (typeof body !== "string") return null;
  const lines = body
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""));
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  for (let i = lines.length - 6; i >= 0; i--) {
    if (
      lines[i] === "---" &&
      lines[i + 1] === "" &&
      lines[i + 2] === FOOTER_MARKER &&
      lines[i + 3].startsWith("task_id: ") &&
      lines[i + 4].startsWith("Implemented by: ") &&
      lines[i + 5].startsWith("Involved AIs: ")
    ) {
      return lines.slice(i, i + 6).join("\n");
    }
  }
  if (lines.some((line) => markerLineText(line) === FOOTER_MARKER)) {
    throw new Error("an AI declaration footer marker is present but the footer block could not be recognized; refusing to update");
  }
  return null;
}

async function toolUpdateBody(env, args, props, kind) {
  const { repo: requestedRepo, number, title, body, task_id } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireNumber(number);
  const hasTitle = title !== undefined;
  const hasBody = body !== undefined;
  if (!hasTitle && !hasBody) throw new Error("at least one of title or body is required");
  if (hasTitle) {
    if (typeof title !== "string" || title.trim().length === 0 || title.length > 256 || /[\r\n]/.test(title)) {
      throw new Error("title must be a single-line string of 1..256 chars");
    }
    requireSha256(args.expected_title_sha256, "expected_title_sha256");
  }
  if (hasBody) {
    if (typeof body !== "string" || body.length === 0 || body.length > 60000) throw new Error("body must be 1..60000 chars");
    requireSha256(args.expected_body_sha256, "expected_body_sha256");
  }
  const current = await githubRequest(env, "GET", `/repos/${repo}/issues/${number}`, undefined, "issue / pull request lookup");
  const isPullRequest = !!(current && current.pull_request);
  if (kind === "issue" && isPullRequest) throw new Error("the target is a pull request; use github_update_pull_request_body");
  if (kind === "pull_request" && !isPullRequest) throw new Error("the target is an issue; use github_update_issue_body");
  const currentBody = typeof current.body === "string" ? current.body : "";
  const currentTitle = typeof current.title === "string" ? current.title : "";
  if (hasBody && (await sha256Hex(currentBody)) !== args.expected_body_sha256) {
    throw new Error("body hash mismatch: the current body does not match expected_body_sha256; re-read the current body and retry");
  }
  if (hasTitle && (await sha256Hex(currentTitle)) !== args.expected_title_sha256) {
    throw new Error("title hash mismatch: the current title does not match expected_title_sha256; re-read the current title and retry");
  }
  if (hasBody) {
    const currentFooter = extractDeclarationFooter(currentBody);
    if (currentFooter !== null && extractDeclarationFooter(body) !== currentFooter) {
      throw new Error("the AI declaration footer in the current body must be preserved exactly; refusing to update");
    }
  }
  // タイトルは送信前に前後の空白を取り除く。GitHub が空白を除いて
  // 保存した場合、応答照合が一致せず、成功していても結果不明に
  // なってしまうため (muse Worker と同じ扱い)。
  const newTitle = hasTitle ? title.trim() : undefined;
  const payload = {};
  if (hasTitle) payload.title = newTitle;
  if (hasBody) payload.body = body;
  const data = await githubRequest(env, "PATCH", `/repos/${repo}/issues/${number}`, payload, "body update");
  // PATCH 応答の事後確認 (muse Worker と同様): 応答が対象そのものを返し、
  // 要求したタイトル・本文がそのまま反映されていることを確認してから
  // 成功とする。対象違い・値の不一致・欠落・非オブジェクトは結果不明
  // として返し、成功の監査ログも書かない。
  const confirmed = data !== null && typeof data === "object"
    && data.id === current.id && data.number === number
    && (!hasTitle || data.title === newTitle)
    && (!hasBody || data.body === body);
  if (!confirmed) {
    throw new Error("github body update: the request was sent but the outcome is unknown (the response did not confirm the requested update); it may already have been applied, so check before retrying");
  }
  const updatedFields = Object.keys(payload);
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: kind === "issue" ? "github_update_issue_body" : "github_update_pull_request_body", repo, number, issue_id: data.id, url: data.html_url, task_id: task_id || null, updated_fields: updatedFields };
  await writeAudit(env, audit, props, data.id);
  return { id: data.id, number: data.number, url: data.html_url, user: data.user && data.user.login, title: data.title, body_sha256: await sha256Hex(typeof data.body === "string" ? data.body : ""), updated_fields: updatedFields };
}

async function toolUpdateIssueBody(env, args, props) {
  return toolUpdateBody(env, args, props, "issue");
}

async function toolUpdatePullRequestBody(env, args, props) {
  return toolUpdateBody(env, args, props, "pull_request");
}

const MARK_READY_MUTATION =
  "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { number isDraft url } } }";
const CONVERT_TO_DRAFT_MUTATION =
  "mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { number isDraft url } } }";

async function toolSetPullRequestDraft(env, args, props) {
  const { repo: requestedRepo, number, draft, task_id } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireNumber(number);
  if (typeof draft !== "boolean") throw new Error("draft must be a boolean (true: convert to draft, false: mark ready for review)");
  const pr = await githubRequest(env, "GET", `/repos/${repo}/pulls/${number}`, undefined, "pull request lookup");
  if (!pr || typeof pr.node_id !== "string" || pr.node_id.length === 0) throw new Error("could not determine the pull request node id");
  if (typeof pr.draft !== "boolean") throw new Error("could not determine the pull request draft state");
  if (pr.draft === draft) {
    return { id: pr.id, number: pr.number, url: pr.html_url, draft: pr.draft, changed: false };
  }
  const data = await graphqlToGitHub(
    env,
    draft ? CONVERT_TO_DRAFT_MUTATION : MARK_READY_MUTATION,
    { id: pr.node_id },
    draft ? "convert pull request to draft" : "mark pull request ready for review"
  );
  const result = data && (draft ? data.convertPullRequestToDraft : data.markPullRequestReadyForReview);
  const updated = result && result.pullRequest;
  // 応答の事後確認 (本文更新と同様): 応答が要求した対象そのもの
  // (番号が一致) で、新しい状態が要求どおりであることを確認して
  // から成功とする。isDraft だけでは対象違いの応答を見分けられない。
  if (!updated || updated.number !== number || updated.isDraft !== draft) {
    throw new Error("github pull request state change: the request was sent but the outcome is unknown (the response did not confirm the new draft state for the requested pull request); it may already have been applied, so check before retrying");
  }
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_set_pull_request_draft", repo, number, pr_id: pr.id, url: updated.url || pr.html_url, task_id: task_id || null, draft };
  await writeAudit(env, audit, props, pr.id);
  return { id: pr.id, number: updated.number, url: updated.url || pr.html_url, draft: updated.isDraft, changed: true };
}

async function toolCloseIssue(env, args, props) {
  const { repo: requestedRepo, number, task_id } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireNumber(number);
  const stateReason = args.state_reason === undefined ? "completed" : args.state_reason;
  if (stateReason !== "completed" && stateReason !== "not_planned") {
    throw new Error('state_reason must be "completed" or "not_planned"');
  }
  const current = await githubRequest(env, "GET", `/repos/${repo}/issues/${number}`, undefined, "issue lookup");
  if (current && current.pull_request) throw new Error("the target is a pull request; closing pull requests is not supported by this tool");
  if (current && current.state === "closed") {
    return { id: current.id, number: current.number, url: current.html_url, state: current.state, state_reason: current.state_reason || null, changed: false };
  }
  const data = await githubRequest(env, "PATCH", `/repos/${repo}/issues/${number}`, { state: "closed", state_reason: stateReason }, "issue close");
  // PATCH 応答の事後確認 (本文更新と同様): 応答が対象そのもので、state と
  // state_reason が要求どおりであることを確認してから成功とする。
  // 確認できない応答は結果不明として返し、成功の監査ログも書かない。
  const confirmed = data !== null && typeof data === "object"
    && data.id === current.id && data.number === number
    && data.state === "closed" && data.state_reason === stateReason;
  if (!confirmed) {
    throw new Error("github issue close: the request was sent but the outcome is unknown (the response did not confirm the closed state); it may already have been applied, so check before retrying");
  }
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_close_issue", repo, number, issue_id: data.id, url: data.html_url, task_id: task_id || null, state_reason: stateReason };
  await writeAudit(env, audit, props, data.id);
  return { id: data.id, number: data.number, url: data.html_url, user: data.user && data.user.login, state: data.state, state_reason: data.state_reason || stateReason, changed: true };
}

// ---- コメント編集・PR クローズ・ブランチ削除 ----
// muse Worker と同じ設計: コメント編集は自 App の bot が投稿した
// Issue / PR の通常コメント (issue comment) に限り (レビューコメントや
// レビュー本文は対象外)、現在の本文の SHA-256 照合を必須とし、PATCH
// 応答の事後確認も行う。
async function toolUpdateComment(env, args, props) {
  const { repo: requestedRepo, comment_id, body, task_id } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  if (!Number.isInteger(comment_id) || comment_id <= 0) throw new Error("comment_id must be a positive integer");
  if (typeof body !== "string" || body.length === 0 || body.length > 60000) throw new Error("body must be 1..60000 chars");
  requireSha256(args.expected_body_sha256, "expected_body_sha256");
  const current = await githubRequest(env, "GET", `/repos/${repo}/issues/comments/${comment_id}`, undefined, "comment lookup");
  const botLogin = await getBotLogin(env);
  if (!current || !current.user || current.user.login !== botLogin) {
    throw new Error("only comments posted by this agent's own GitHub App bot can be edited");
  }
  const currentBody = typeof current.body === "string" ? current.body : "";
  if ((await sha256Hex(currentBody)) !== args.expected_body_sha256) {
    throw new Error("body hash mismatch: the current comment body does not match expected_body_sha256; re-read the current comment and retry");
  }
  const data = await githubRequest(env, "PATCH", `/repos/${repo}/issues/comments/${comment_id}`, { body }, "comment update");
  // PATCH 応答の事後確認 (本文更新と同様): 応答が対象そのものを返し、
  // 要求した本文がそのまま反映されていることを確認してから成功とする。
  // 確認できない応答は結果不明として返し、成功の監査ログも書かない。
  const confirmed = data !== null && typeof data === "object"
    && data.id === comment_id && data.body === body;
  if (!confirmed) {
    throw new Error("github comment update: the request was sent but the outcome is unknown (the response did not confirm the requested update); it may already have been applied, so check before retrying");
  }
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_update_comment", repo, comment_id, url: data.html_url, task_id: task_id || null };
  await writeAudit(env, audit, props, data.id);
  return { id: data.id, url: data.html_url, user: data.user && data.user.login, body_sha256: await sha256Hex(body) };
}

// PR クローズはマージせずに閉じるだけであり、マージは行わない。
// 既に閉じている PR では何もせず changed: false を返す (冪等)。
async function toolClosePullRequest(env, args, props) {
  const { repo: requestedRepo, number, task_id } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireNumber(number);
  const current = await githubRequest(env, "GET", `/repos/${repo}/pulls/${number}`, undefined, "pull request lookup");
  if (current && current.state === "closed") {
    // 既に閉じているなら何もしない (冪等)。監査ログも書かない。
    return { id: current.id, number: current.number, url: current.html_url, state: current.state, merged: !!current.merged_at, changed: false };
  }
  const data = await githubRequest(env, "PATCH", `/repos/${repo}/pulls/${number}`, { state: "closed" }, "pull request close");
  // PATCH 応答の事後確認 (本文更新と同様): 応答が対象そのもので、state が
  // closed であることを確認してから成功とする。確認できない応答は
  // 結果不明として返し、成功の監査ログも書かない。
  const confirmed = data !== null && typeof data === "object"
    && data.id === current.id && data.number === number
    && data.state === "closed";
  if (!confirmed) {
    throw new Error("github pull request close: the request was sent but the outcome is unknown (the response did not confirm the closed state); it may already have been applied, so check before retrying");
  }
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_close_pull_request", repo, number, pr_id: data.id, url: data.html_url, task_id: task_id || null };
  await writeAudit(env, audit, props, data.id);
  return { id: data.id, number: data.number, url: data.html_url, user: data.user && data.user.login, state: data.state, merged: !!data.merged_at, changed: true };
}

// ブランチ削除は、先端が動いたブランチを誤って消す事故を防ぐため、
// 現在の先端 OID と expected_oid の一致を必須にする。削除そのものも、
// REST の無条件 DELETE ではなく、GraphQL updateRefs で beforeOid に
// 現在の先端を固定し、afterOid にゼロ OID を指定する条件付き更新として
// 実行する。照合の後に先端が動いていた場合、別の先端を消すのではなく
// 前提条件の不一致 (STALE_DATA) で拒否される。デフォルトブランチは
// 削除しない。open な PR が head / base として使っているブランチも
// 削除しない (head ブランチを消すとその PR は閉じ、base ブランチを
// 消すとその PR に影響する事故は、先端 OID の照合では防げないため、
// 削除前に open な PR の使用状況を確認する)。削除後は ref が消えて
// いることを厳格な照合で再確認してから成功とする。再確認で ref の
// 状態が判定できない場合 (不正な応答・通信失敗) は結果不明として
// 扱い、成功の監査ログも書かない (muse Worker と同じ規則)。
const DELETE_BRANCH_MUTATION =
  "mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }";
const ZERO_OID = "0".repeat(40);

async function toolDeleteBranch(env, args, props) {
  const { repo: requestedRepo, branch, task_id } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  if (typeof branch !== "string" || branch.length === 0 || branch.length > 255 || /\s/.test(branch) || branch.startsWith("refs/") ||
      branch.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new Error("branch must be an unqualified branch name without whitespace (1..255 chars)");
  }
  if (typeof (args || {}).expected_oid !== "string" || !/^[0-9a-fA-F]{40}$/.test(args.expected_oid)) {
    throw new Error("expected_oid must be a 40-char hex commit OID");
  }
  const repoData = await githubRequest(env, "GET", `/repos/${repo}`, undefined, "repo lookup");
  if (typeof repoData.default_branch !== "string" || repoData.default_branch.length === 0) throw new Error("could not determine the default branch");
  if (branch === repoData.default_branch) throw new Error("the default branch cannot be deleted");
  // The PR check below cannot see open PRs targeting another repository.
  if (repoData.fork !== false || repoData.forks_count !== 0 || repoData.network_count !== 0) {
    throw new Error("cannot rule out cross-repository PRs in a fork network");
  }
  if (typeof repoData.node_id !== "string" || repoData.node_id.length === 0) throw new Error("could not determine the repository id");
  const current = await getRefShaOrNull(env, repo, branch);
  if (!current) throw new Error(`branch not found: ${branch}`);
  if (current.toLowerCase() !== args.expected_oid.toLowerCase()) {
    throw new Error("branch head mismatch: the branch's current head does not match expected_oid; re-read the current head and retry");
  }
  // open な PR が head / base として使っているブランチは削除しない。
  // head の照会は同一リポジトリ内の head (所有者:ブランチ名) に限る
  // (フォーク側の同名ブランチはこのリポジトリのブランチではない)。
  // base の照会は、このリポジトリのブランチを対象にする PR をすべて拾う。
  const owner = repo.split("/")[0];
  const headUse = await githubRequest(env, "GET", `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=100`, undefined, "pull request usage lookup");
  const baseUse = await githubRequest(env, "GET", `/repos/${repo}/pulls?state=open&base=${encodeURIComponent(branch)}&per_page=100`, undefined, "pull request usage lookup");
  if (!Array.isArray(headUse) || !Array.isArray(baseUse)) {
    throw new Error("github branch deletion: could not confirm whether open pull requests use this branch; check before retrying");
  }
  const usedBy = [];
  for (const [prs, role] of [[headUse, "head"], [baseUse, "base"]]) {
    for (const pr of prs) {
      usedBy.push(pr && typeof pr.number === "number" ? `#${pr.number} (${role})` : `an open pull request (${role})`);
    }
  }
  if (usedBy.length > 0) {
    throw new Error(`branch is used by open pull request(s) (${usedBy.join(", ")}); close or retarget those pull requests before deleting the branch`);
  }
  const variables = {
    input: {
      repositoryId: repoData.node_id,
      refUpdates: [{ name: `refs/heads/${branch}`, afterOid: ZERO_OID, beforeOid: current }],
    },
  };
  const data = await graphqlToGitHub(env, DELETE_BRANCH_MUTATION, variables, "branch deletion");
  if (!data || typeof data.updateRefs !== "object" || data.updateRefs === null) {
    throw new Error("github branch deletion: the request was sent but the outcome is unknown (the response did not confirm the update); it may already have been applied, so check before retrying");
  }
  let remaining;
  try {
    remaining = await getRefShaOrNull(env, repo, branch);
  } catch (e) {
    throw new Error(`github branch deletion: the request was sent but the outcome is unknown (the post-delete check failed: ${e.message}); it may already have been applied, so check before retrying`);
  }
  if (remaining) {
    throw new Error("github branch deletion: the request was sent but the branch still exists; check before retrying");
  }
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_delete_branch", repo, branch, deleted_oid: current, task_id: task_id || null };
  await writeAudit(env, audit, props, current);
  return { repo, branch, deleted_oid: current, deleted: true };
}

// ---- ラベル付与・取り外し・ラベル作成 ----
// muse Worker と同じ設計: ラベル付与は、付けるラベルがすべてリポジトリに
// 存在することを付与前に照会で確かめ、存在しない名前があれば何も書き
// 込まずに拒否する (GitHub の付与 API は存在しない名前を自動で作って
// 付ける可能性があるため、API 側の拒否には頼らない)。既に付いている
// ラベルは冪等として成功扱いにし、結果には対象の現在のラベル一覧を含める。
// ラベル取り外しも、付いていないラベルでは何もせず changed: false を
// 返す (冪等)。ラベル作成は、同名のラベルが既にある場合、属性 (色・
// 説明) が同一なら冪等として成功扱いにし、属性が異なる場合は黙って
// 上書きせず拒否する。いずれも応答で対象の同一性と結果を確認し、
// 確認できない応答は結果不明として扱う (成功の監査ログも書かない)。
// ラベル名の同一性は大文字小文字を区別しない (GitHub のラベル名は
// 大文字小文字を区別せず一意)。
// 事前状態のラベル一覧が不正な応答 (null や名前のない要素) は空とは
// みなさず fail-closed とする。ラベル名の "." と ".." は
// encodeURIComponent を素通りして URL のパス正規化で別の endpoint へ
// 化けるため、名前として拒否する。
function requireLabelName(value, name) {
  if (typeof value !== "string" || value.length === 0 || value.length > 50 || value.trim().length === 0) {
    throw new Error(`${name} must be a string of 1..50 chars`);
  }
  if (value === "." || value === "..") {
    throw new Error(`${name} must not be "." or ".."`);
  }
}

function requireLabelColor(value) {
  if (typeof value !== "string" || !/^#?[0-9a-fA-F]{6}$/.test(value)) {
    throw new Error("color must be a 6-digit hex string (a leading # is optional)");
  }
  return value.replace(/^#/, "").toLowerCase();
}

function sameLabelName(a, b) {
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

function labelNamesOf(labels) {
  if (!Array.isArray(labels)) return null;
  const names = [];
  for (const l of labels) {
    if (!l || typeof l.name !== "string") return null;
    names.push(l.name);
  }
  return names;
}

// ラベルの説明を正規化する。GitHub は説明なしを null で返すため、null は
// 空文字と等価として扱う。説明が欠落している・文字列でない場合は属性を
// 確認できないため null を返し、呼び出し側で結果不明に倒す。
function labelDescriptionOf(label) {
  if (!label || typeof label !== "object") return null;
  if (label.description === null) return "";
  if (typeof label.description === "string") return label.description;
  return null;
}

async function toolAddLabels(env, args, props) {
  const { repo: requestedRepo, number, task_id } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireNumber(number);
  const labels = args && args.labels;
  if (!Array.isArray(labels) || labels.length === 0 || labels.length > 100) {
    throw new Error("labels must be an array of 1..100 label names");
  }
  for (const l of labels) requireLabelName(l, "labels entry");
  // 大文字小文字違いの重複は 1 件にまとめる (GitHub では同じラベル)。
  const requested = [];
  const seen = new Set();
  for (const l of labels) {
    const key = l.toLowerCase();
    if (!seen.has(key)) { seen.add(key); requested.push(l); }
  }
  const current = await githubRequest(env, "GET", `/repos/${repo}/issues/${number}`, undefined, "issue / pull request lookup");
  if (!current || current.number !== number || typeof current.id !== "number") {
    throw new Error("could not confirm the target issue / pull request");
  }
  const attached = labelNamesOf(current.labels);
  if (!attached) {
    // 事前状態のラベル一覧が不正な応答は空とみなさない (fail-closed)。
    throw new Error("github label addition: the target lookup response did not include a valid label list; the label state is unknown, so check before retrying");
  }
  const toAdd = requested.filter((l) => !attached.some((n) => sameLabelName(n, l)));
  if (toAdd.length === 0) {
    // すべて付いているなら何もしない (冪等)。監査ログも書かない。
    return { id: current.id, number, url: current.html_url, labels: attached, added: [], changed: false };
  }
  // 付与前の存在確認: 付けるラベルがすべてリポジトリに存在することを
  // 照会で確かめる。1 件でも存在しなければ何も書き込まずに拒否する。
  // 照会自体が失敗した場合 (404 以外のエラー・不正な応答・通信失敗) は
  // getLabelOrNull が状態不明として投げるため、そのまま伝播して
  // 書き込まない (監査ログも書かない)。
  const missing = [];
  for (const name of toAdd) {
    if (!(await getLabelOrNull(env, repo, name))) missing.push(name);
  }
  if (missing.length > 0) {
    throw new Error(`github label addition: label(s) ${missing.map((n) => JSON.stringify(n)).join(", ")} do not exist in the repository; refusing to add labels (nothing was written)`);
  }
  const data = await githubRequest(env, "POST", `/repos/${repo}/issues/${number}/labels`, { labels: requested }, "label addition");
  // 応答の事後確認: 応答が対象のラベル一覧であり、要求したラベルが
  // すべて含まれていることを確認してから成功とする。
  const resultNames = labelNamesOf(data);
  if (!resultNames || !requested.every((l) => resultNames.some((n) => sameLabelName(n, l)))) {
    throw new Error("github label addition: the request was sent but the outcome is unknown (the response did not confirm the requested labels); it may already have been applied, so check before retrying");
  }
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_add_labels", repo, number, issue_id: current.id, url: current.html_url, task_id: task_id || null, labels: resultNames, added: toAdd };
  await writeAudit(env, audit, props, current.id);
  return { id: current.id, number, url: current.html_url, labels: resultNames, added: toAdd, changed: true };
}

async function toolRemoveLabel(env, args, props) {
  const { repo: requestedRepo, number, label, task_id } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireNumber(number);
  requireLabelName(label, "label");
  const current = await githubRequest(env, "GET", `/repos/${repo}/issues/${number}`, undefined, "issue / pull request lookup");
  if (!current || current.number !== number || typeof current.id !== "number") {
    throw new Error("could not confirm the target issue / pull request");
  }
  const attached = labelNamesOf(current.labels);
  if (!attached) {
    // 事前状態のラベル一覧が不正な応答は空とみなさない (fail-closed)。
    // 空と誤認すると、付いていないことへの成功 (changed: false) を偽る。
    throw new Error("github label removal: the target lookup response did not include a valid label list; the label state is unknown, so check before retrying");
  }
  if (!attached.some((n) => sameLabelName(n, label))) {
    // 付いていないなら何もしない (冪等)。監査ログも書かない。
    return { id: current.id, number, url: current.html_url, labels: attached, changed: false };
  }
  const data = await githubRequest(env, "DELETE", `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(label)}`, undefined, "label removal");
  // 応答の事後確認: 応答が対象の残りラベル一覧であり、取り外した
  // ラベルが含まれていないことを確認してから成功とする。
  const resultNames = labelNamesOf(data);
  if (!resultNames || resultNames.some((n) => sameLabelName(n, label))) {
    throw new Error("github label removal: the request was sent but the outcome is unknown (the response did not confirm the removal); it may already have been applied, so check before retrying");
  }
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_remove_label", repo, number, issue_id: current.id, url: current.html_url, task_id: task_id || null, label, labels: resultNames };
  await writeAudit(env, audit, props, current.id);
  return { id: current.id, number, url: current.html_url, labels: resultNames, changed: true };
}

// リポジトリのラベルを名前で取得する。ラベルがなければ null。
// 「不在」と言えるのは 404 のときだけとする。200 の応答は、対象の
// ラベルそのものであること (名前が大文字小文字を除いて一致し、ID を
// 持ち、説明が文字列または null であること) を確認する。不正な応答や通信失敗は、ラベルの状態が
// 分からないため結果不明として投げる (getRefShaOrNull と同じ規則)。
async function getLabelOrNull(env, repo, name) {
  const token = await getInstallationToken(env);
  let res;
  try {
    res = await fetch(`https://api.github.com/repos/${repo}/labels/${encodeURIComponent(name)}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "github-poster-mcp" },
    });
  } catch (e) {
    throw new Error(`github label lookup: the request failed (${e.message}); the label state is unknown, so check before retrying`);
  }
  if (res.status === 404) return null;
  let data;
  try {
    data = await res.json();
  } catch (e) {
    throw new Error("github label lookup: the response could not be read; the label state is unknown, so check before retrying");
  }
  if (!res.ok) throw new Error(`github label lookup failed: ${res.status} ${JSON.stringify(data).slice(0, 300)}`);
  if (!data || typeof data.id !== "number" || !sameLabelName(data.name, name) || labelDescriptionOf(data) === null) {
    throw new Error("github label lookup: the response did not confirm the requested label; the label state is unknown, so check before retrying");
  }
  return data;
}

async function toolCreateLabel(env, args, props) {
  const { repo: requestedRepo, name, task_id } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireLabelName(name, "name");
  const color = requireLabelColor(args && args.color);
  let description = "";
  if (args && args.description !== undefined) {
    if (typeof args.description !== "string" || args.description.length > 100) {
      throw new Error("description must be a string of at most 100 chars");
    }
    description = args.description;
  }
  const existing = await getLabelOrNull(env, repo, name);
  if (existing) {
    const existingColor = typeof existing.color === "string" ? existing.color.replace(/^#/, "").toLowerCase() : "";
    // getLabelOrNull が説明の型 (文字列または null) を確認済みのため、
    // ここでは null を空文字へ正規化するだけでよい。
    const existingDescription = labelDescriptionOf(existing);
    if (existingColor === color && existingDescription === description) {
      // 同名・同一属性なら何もしない (冪等)。監査ログも書かない。
      return { id: existing.id, name: existing.name, color: existingColor, description: existingDescription, created: false };
    }
    throw new Error(`a label named "${name}" already exists with different attributes (color: ${existingColor || "(none)"}, description: ${JSON.stringify(existingDescription)}); refusing to overwrite it`);
  }
  const payload = { name, color };
  if (description) payload.description = description;
  const data = await githubRequest(env, "POST", `/repos/${repo}/labels`, payload, "label creation");
  // 応答の事後確認: 応答が要求したラベルそのもの (名前・色・説明が一致)
  // であることを確認してから成功とする。説明が欠落・不一致の応答は
  // 確認できたとは言わず、結果不明として成功の監査ログも書かない。
  const confirmedDescription = data !== null && typeof data === "object" ? labelDescriptionOf(data) : null;
  const confirmed = data !== null && typeof data === "object"
    && typeof data.id === "number"
    && sameLabelName(data.name, name)
    && typeof data.color === "string" && data.color.replace(/^#/, "").toLowerCase() === color
    && confirmedDescription === description;
  if (!confirmed) {
    throw new Error("github label creation: the request was sent but the outcome is unknown (the response did not confirm the requested label); it may already have been created, so check before retrying");
  }
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_create_label", repo, label_id: data.id, name: data.name, color, task_id: task_id || null };
  await writeAudit(env, audit, props, data.id);
  return { id: data.id, name: data.name, color, description: confirmedDescription, created: true };
}

// ---- PR の base 変更 ----
// muse Worker と同じ設計: 積み上げ PR の retarget 用途。base の取り違えを
// 防ぐため、現在の base と引数 expected_base の一致を必須にする (楽観的
// 照合)。一致しない場合は変更せず拒否する。新しい base のブランチが
// 存在しない場合と、head ブランチ自身を base に指定した場合は拒否する。
// 既に新しい base になっている場合は何もせず changed: false を返す
// (冪等)。変更は PATCH の応答が対象そのものを返し、base が新しい base に
// 変わり、head が変更前と一致していることを確認してから成功とし、
// 確認できない応答は結果不明として扱う (成功の監査ログも書かない)。
// base を変えると PR の差分と比較対象が変わり、mergeable 状態も変わり
// 得るため、戻り値には変更後の base と head を含める。
// ブランチ名の検証は muse Worker の requireBranchName と同一。
function requireBranchName(value, name) {
  if (typeof value !== "string" || value.length === 0 || value.length > 255 || /\s/.test(value) || value.startsWith("refs/") ||
      value.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new Error(`${name} must be an unqualified branch name without whitespace (1..255 chars)`);
  }
}

async function toolChangePullRequestBase(env, args, props) {
  const { repo: requestedRepo, number, base, task_id } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireNumber(number);
  requireBranchName(base, "base");
  requireBranchName(args && args.expected_base, "expected_base");
  const expectedBase = args.expected_base;
  const current = await githubRequest(env, "GET", `/repos/${repo}/pulls/${number}`, undefined, "pull request lookup");
  if (!current || current.number !== number || typeof current.id !== "number" ||
      !current.base || typeof current.base.ref !== "string" ||
      !current.head || typeof current.head.ref !== "string") {
    throw new Error("could not confirm the target pull request");
  }
  if (current.state !== "open") throw new Error("only open pull requests can change base");
  const currentBase = current.base.ref;
  const headRef = current.head.ref;
  if (currentBase !== expectedBase) {
    throw new Error(`base mismatch: the pull request's current base is "${currentBase}", not expected_base "${expectedBase}"; re-read the current base and retry`);
  }
  if (currentBase === base) {
    // 既に新しい base なら何もしない (冪等)。監査ログも書かない。
    return { id: current.id, number, url: current.html_url, base: currentBase, head: headRef, changed: false };
  }
  if (base === headRef) {
    throw new Error("the new base must not be the pull request's own head branch");
  }
  // 新しい base のブランチが存在することを照会で確かめる。「不在」と
  // 言えるのは対象 ref への 404 のときだけであり、不正な応答・通信失敗は
  // getRefShaOrNull が状態不明として投げるため、そのまま伝播して
  // 書き込まない (監査ログも書かない)。
  const baseSha = await getRefShaOrNull(env, repo, base);
  if (!baseSha) throw new Error(`base branch not found: ${base}`);
  const data = await githubRequest(env, "PATCH", `/repos/${repo}/pulls/${number}`, { base }, "pull request base change");
  // PATCH 応答の事後確認 (本文更新と同様): 応答が対象そのものを返し、
  // base が新しい base に変わり、head が変更前と一致していることを
  // 確認してから成功とする。確認できない応答は結果不明として返し、
  // 成功の監査ログも書かない。
  const confirmed = data !== null && typeof data === "object"
    && data.id === current.id && data.number === number
    && data.base && data.base.ref === base
    && data.head && data.head.ref === headRef;
  if (!confirmed) {
    throw new Error("github pull request base change: the request was sent but the outcome is unknown (the response did not confirm the new base); it may already have been applied, so check before retrying");
  }
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_change_pull_request_base", repo, number, pr_id: data.id, url: data.html_url, task_id: task_id || null, base_from: currentBase, base_to: base, head: headRef };
  await writeAudit(env, audit, props, data.id);
  return { id: data.id, number: data.number, url: data.html_url, base: data.base.ref, head: data.head.ref, changed: true };
}

// ---- ブランチマージ ----
// muse Worker と同じ設計: 積み上げ PR で上流ブランチやデフォルト
// ブランチの進みを PR ブランチへ取り込む用途。取り込み先 (base) が
// リポジトリのデフォルトブランチの場合は拒否する。base と head が
// 同じブランチの場合も拒否する。両ブランチの存在と、現在の base 先端が
// 必須引数 expected_base_oid と一致することを確認し、一致しない場合は
// マージしない (楽観的照合)。head が既に base へ取り込み済み (祖先) の
// 場合は何もせず changed: false を返す (冪等)。マージは GitHub の
// Merge a branch API で行い、競合 (409) は自動解決せずそのまま返す。
// 応答のマージコミットについて、親に変更前の base 先端と head 先端が
// 含まれることを確認してから成功とし、確認できない応答は結果不明
// として扱う (成功の監査ログも書かない)。
// 取り込み元は、存在照会で読み取った head 先端 OID に固定する。
// compare は baseOid...headOid を比較し、Merge a branch API の head
// にもその OID を渡すため、照会後に head ブランチが動いても、対象は
// 読み取ったコミットだけになる。
// 残存リスク: 照合からマージまでの間に base が動く競合は防げない。
// Merge a branch API には expected_base_oid を渡す条件がないため、
// expected_base_oid の照合は呼び出し時点で古い前提を検出するための
// ものであり、マージ自体は API 呼び出し時点の base 先端に対して行われる。
function isCommitOid(value) {
  return typeof value === "string" && /^[0-9a-fA-F]{40}$/.test(value);
}

async function getBranchComparison(env, repo, baseOid, headOid) {
  const data = await githubRequest(env, "GET", `/repos/${repo}/compare/${baseOid}...${headOid}`, undefined, "branch comparison");
  const status = data && data.status;
  const aheadBy = data && data.ahead_by;
  const behindBy = data && data.behind_by;
  const baseCommitOid = data && data.base_commit && data.base_commit.sha;
  const mergeBaseOid = data && data.merge_base_commit && data.merge_base_commit.sha;
  const statuses = ["ahead", "behind", "identical", "diverged"];
  if (!data || typeof data !== "object" || !statuses.includes(status) ||
      !Number.isInteger(aheadBy) || aheadBy < 0 ||
      !Number.isInteger(behindBy) || behindBy < 0 ||
      !isCommitOid(baseCommitOid) || baseCommitOid.toLowerCase() !== baseOid ||
      !isCommitOid(mergeBaseOid)) {
    throw new Error("github branch comparison: the response did not confirm the requested branches and head oids; the branch state is unknown, so check before retrying");
  }
  const alreadyMerged = (status === "behind" || status === "identical") && aheadBy === 0;
  const needsMerge = (status === "ahead" || status === "diverged") && aheadBy > 0;
  if (!alreadyMerged && !needsMerge) {
    throw new Error("github branch comparison: the response did not consistently report whether the head branch is already merged; the branch state is unknown, so check before retrying");
  }
  if (alreadyMerged && mergeBaseOid.toLowerCase() !== headOid) {
    throw new Error("github branch comparison: the response did not confirm the head branch as an ancestor of the base branch; the branch state is unknown, so check before retrying");
  }
  return { alreadyMerged };
}

async function toolMergeBranch(env, args, props) {
  const { repo: requestedRepo, base, head, task_id } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireBranchName(base, "base");
  requireBranchName(head, "head");
  if (!isCommitOid(args && args.expected_base_oid)) {
    throw new Error("expected_base_oid must be a 40-char hex commit OID");
  }
  const expectedBaseOid = args.expected_base_oid.toLowerCase();
  if (base === head) throw new Error("base and head must be different branches");
  const repoData = await githubRequest(env, "GET", `/repos/${repo}`, undefined, "repo lookup");
  if (!repoData || typeof repoData.default_branch !== "string" || repoData.default_branch.length === 0) {
    throw new Error("could not determine the default branch");
  }
  if (base === repoData.default_branch) {
    throw new Error("the default branch cannot be the merge target; merge into a working branch instead");
  }
  // 両ブランチの存在確認。「不在」と言えるのは対象 ref への 404 の
  // ときだけであり、不正な応答・通信失敗は getRefShaOrNull が状態不明
  // として投げるため、そのまま伝播して書き込まない (監査ログも書かない)。
  const baseOidOrNull = await getRefShaOrNull(env, repo, base);
  if (!baseOidOrNull) throw new Error(`base branch not found: ${base}`);
  const baseOid = baseOidOrNull.toLowerCase();
  if (baseOid !== expectedBaseOid) {
    throw new Error("base head mismatch: the base branch's current head does not match expected_base_oid; re-read the current head and retry");
  }
  const headOidOrNull = await getRefShaOrNull(env, repo, head);
  if (!headOidOrNull) throw new Error(`head branch not found: ${head}`);
  const headOid = headOidOrNull.toLowerCase();
  const comparison = await getBranchComparison(env, repo, baseOid, headOid);
  if (comparison.alreadyMerged) {
    // 既に取り込み済みなら何もしない (冪等)。マージ API は呼ばず、
    // 監査ログも書かない。
    return { repo, base, head, base_oid: baseOid, head_oid: headOid, merge_commit_oid: null, changed: false };
  }
  const data = await githubRequest(env, "POST", `/repos/${repo}/merges`, { base, head: headOid }, "branch merge");
  // 応答の事後確認: 応答がマージコミットそのものであり、その親に
  // 変更前の base 先端と head 先端が含まれることを確認してから成功
  // とする。確認できない応答は結果不明として返し、成功の監査ログも
  // 書かない。
  const parentOids = data && Array.isArray(data.parents)
    ? data.parents.map((p) => p && typeof p.sha === "string" ? p.sha.toLowerCase() : null)
    : [];
  const confirmed = data !== null && typeof data === "object"
    && isCommitOid(data.sha)
    && parentOids.length === 2
    && parentOids.includes(baseOid)
    && parentOids.includes(headOid);
  if (!confirmed) {
    throw new Error("github branch merge: the request was sent but the outcome is unknown (the response did not confirm a merge commit whose parents are the previous base and head oids); it may already have been applied, so check before retrying");
  }
  const mergeCommitOid = data.sha.toLowerCase();
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_merge_branch", repo, base, head, base_oid: baseOid, head_oid: headOid, merge_commit_oid: mergeCommitOid, url: data.html_url || null, task_id: task_id || null };
  await writeAudit(env, audit, props, mergeCommitOid);
  return { repo, base, head, base_oid: baseOid, head_oid: headOid, merge_commit_oid: mergeCommitOid, url: data.html_url || null, changed: true };
}

// ---- ブランチ先端の force 更新 ----
// muse Worker と同じ設計: リベース後の PR ブランチの先端を、リポジトリ
// 内に既に存在するコミットへ付け替える用途 (リベース後のコミット自体は
// 呼び出し側がリポジトリ内に用意済みであることが前提で、このツールは
// ブランチ先端の付け替えだけを担う)。この操作は履歴を書き換える:
// 先端を付け替えると、それまで先端だったコミットはそのブランチから
// 到達できなくなり、取り消しが効かない場合がある。そのため安全策として
// 次を必須にする:
// - リポジトリのデフォルトブランチは拒否する。
// - 現在の先端と必須引数 expected_oid の一致を必須とし、一致しない場合は
//   更新しない。更新自体も、ブランチ削除と同じく GraphQL updateRefs で
//   beforeOid に現在の先端を固定し、force を有効にした条件付き更新として
//   実行するため、照合の後に先端が動いていた場合は、前提条件の不一致
//   (STALE_DATA) で拒否される。
// - 移動先 new_oid は、リポジトリ内のコミットとして存在することを照会で
//   確かめる。存在しない場合は拒否し、照会で状態が判定できない場合
//   (不正な応答・通信失敗) は書き込まない。
// - 既に先端が new_oid の場合は何もせず changed: false を返す (冪等。
//   更新 API は呼ばず、監査ログも書かない)。
// - 更新後は ref を読み戻し、先端が new_oid と一致することを確認してから
//   成功とする。確認できない場合は結果不明として扱い、成功の監査ログも
//   書かない。
const FORCE_UPDATE_BRANCH_MUTATION =
  "mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }";

// リポジトリ内のコミットを OID で取得する。コミットがなければ null。
// 「不在」と言えるのは 404 のときだけとする。200 の応答は、対象の
// コミットそのものであること (SHA が一致すること) を確認する。不正な
// 応答や通信失敗は、コミットの状態が分からないため結果不明として投げる
// (getRefShaOrNull / getLabelOrNull と同じ規則)。
async function getCommitOrNull(env, repo, oid) {
  const token = await getInstallationToken(env);
  let res;
  try {
    res = await fetch(`https://api.github.com/repos/${repo}/git/commits/${oid}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "github-poster-mcp" },
    });
  } catch (e) {
    throw new Error(`github commit lookup: the request failed (${e.message}); the commit state is unknown, so check before retrying`);
  }
  if (res.status === 404) return null;
  let data;
  try {
    data = await res.json();
  } catch (e) {
    throw new Error("github commit lookup: the response could not be read; the commit state is unknown, so check before retrying");
  }
  if (!res.ok) throw new Error(`github commit lookup failed: ${res.status} ${JSON.stringify(data).slice(0, 300)}`);
  if (!data || typeof data.sha !== "string" || data.sha.toLowerCase() !== oid.toLowerCase()) {
    throw new Error("github commit lookup: the response did not confirm the requested commit; the commit state is unknown, so check before retrying");
  }
  return data;
}

async function toolForceUpdateBranch(env, args, props) {
  const { repo: requestedRepo, branch, task_id } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireBranchName(branch, "branch");
  if (!isCommitOid(args && args.expected_oid)) {
    throw new Error("expected_oid must be a 40-char hex commit OID");
  }
  if (!isCommitOid(args && args.new_oid)) {
    throw new Error("new_oid must be a 40-char hex commit OID");
  }
  const expectedOid = args.expected_oid.toLowerCase();
  const newOid = args.new_oid.toLowerCase();
  const repoData = await githubRequest(env, "GET", `/repos/${repo}`, undefined, "repo lookup");
  if (typeof repoData.default_branch !== "string" || repoData.default_branch.length === 0) throw new Error("could not determine the default branch");
  if (branch === repoData.default_branch) throw new Error("the default branch cannot be force-updated");
  if (typeof repoData.node_id !== "string" || repoData.node_id.length === 0) throw new Error("could not determine the repository id");
  const currentOrNull = await getRefShaOrNull(env, repo, branch);
  if (!currentOrNull) throw new Error(`branch not found: ${branch}`);
  const current = currentOrNull.toLowerCase();
  if (current !== expectedOid) {
    throw new Error("branch head mismatch: the branch's current head does not match expected_oid; re-read the current head and retry");
  }
  if (current === newOid) {
    // 既に移動先を指しているなら何もしない (冪等)。更新 API は呼ばず、
    // 監査ログも書かない。
    return { repo, branch, previous_oid: current, oid: newOid, changed: false };
  }
  // 移動先のコミットがリポジトリ内に存在することを照会で確かめる。
  // 「不在」と言えるのは対象コミットへの 404 のときだけであり、不正な
  // 応答・通信失敗は getCommitOrNull が状態不明として投げるため、
  // そのまま伝播して書き込まない (監査ログも書かない)。
  const target = await getCommitOrNull(env, repo, newOid);
  if (!target) throw new Error(`commit not found in the repository: ${newOid}`);
  const variables = {
    input: {
      repositoryId: repoData.node_id,
      refUpdates: [{ name: `refs/heads/${branch}`, afterOid: newOid, beforeOid: current, force: true }],
    },
  };
  const data = await graphqlToGitHub(env, FORCE_UPDATE_BRANCH_MUTATION, variables, "branch force update");
  if (!data || typeof data.updateRefs !== "object" || data.updateRefs === null) {
    throw new Error("github branch force update: the request was sent but the outcome is unknown (the response did not confirm the update); it may already have been applied, so check before retrying");
  }
  let after;
  try {
    after = await getRefShaOrNull(env, repo, branch);
  } catch (e) {
    throw new Error(`github branch force update: the request was sent but the outcome is unknown (the post-update check failed: ${e.message}); it may already have been applied, so check before retrying`);
  }
  if (!after || after.toLowerCase() !== newOid) {
    throw new Error("github branch force update: the request was sent but the outcome is unknown (the post-update check did not confirm the new head); it may already have been applied, so check before retrying");
  }
  const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot", tool: "github_force_update_branch", repo, branch, previous_oid: current, oid: newOid, task_id: task_id || null };
  await writeAudit(env, audit, props, newOid);
  return { repo, branch, previous_oid: current, oid: newOid, changed: true };
}

// ---- 読み取り系ツール ----
// muse Worker と同じ設計 (.dotfiles Issue #511): PAT の完全代替に向けた
// 読み取り専用ツール群。書き込みは一切行わず、GitHub API の呼び出しは
// 原則 GET のみ (コメント状態取得の固定読み取り専用 GraphQL query の POST は例外)。インストール範囲の制限は書き込み系と同様に適用する。
// 監査ログは書かない (github_get_capabilities と同じ扱いで、本文などの
// 大きなデータもログへ残さない)。応答は、対象そのものであること
// (番号・ID・SHA の一致) を確認してから整形して返し、確認できない
// 応答はエラーにする。
// コメント本文の切り詰め上限と、ファイル内容の読み取り上限。
const MAX_COMMENT_BODY_CHARS = 4000;
const MAX_FILE_CONTENT_BYTES = 256 * 1024;

function requireRepoPath(value, name) {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096 || value.startsWith("/") || value.includes("\0") ||
      value.split("/").some((seg) => seg === "" || seg === "..")) {
    throw new Error(`${name} must be a repository-relative path`);
  }
}

function readAssigneeLogins(data, what) {
  if (data.assignees === undefined) return [];
  if (!Array.isArray(data.assignees)) {
    throw new Error(`github ${what}: the response did not include a valid assignee list`);
  }
  const logins = [];
  for (const a of data.assignees) {
    if (!a || typeof a.login !== "string") {
      throw new Error(`github ${what}: the response did not include a valid assignee list`);
    }
    logins.push(a.login);
  }
  return logins;
}

function readLabelNames(data, what) {
  const names = labelNamesOf(data.labels);
  if (!names) throw new Error(`github ${what}: the response did not include a valid label list`);
  return names;
}

function readAuthorLogin(data) {
  return data.user && typeof data.user.login === "string" ? data.user.login : null;
}

async function toolGetIssue(env, args, props) {
  const { repo: requestedRepo, number } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireNumber(number);
  const data = await githubRequest(env, "GET", `/repos/${repo}/issues/${number}`, undefined, "issue lookup");
  if (!data || typeof data !== "object" || data.number !== number || typeof data.id !== "number") {
    throw new Error("github issue lookup: the response did not confirm the requested issue");
  }
  // 種別判定は本文更新ツールと揃える: PR の番号が渡された場合は、
  // Issue として中身を返さず、PR 用ツールの利用を促して拒否する。
  if (data.pull_request) throw new Error("the target is a pull request; use github_get_pull_request");
  const body = typeof data.body === "string" ? data.body : "";
  return {
    id: data.id,
    number: data.number,
    url: data.html_url,
    title: typeof data.title === "string" ? data.title : "",
    body,
    body_sha256: await sha256Hex(body),
    state: data.state,
    state_reason: data.state_reason || null,
    labels: readLabelNames(data, "issue lookup"),
    assignees: readAssigneeLogins(data, "issue lookup"),
    author: readAuthorLogin(data),
    comments: typeof data.comments === "number" ? data.comments : null,
    created_at: data.created_at || null,
    updated_at: data.updated_at || null,
    closed_at: data.closed_at || null,
  };
}

async function toolGetPullRequest(env, args, props) {
  const { repo: requestedRepo, number } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireNumber(number);
  const data = await githubRequest(env, "GET", `/repos/${repo}/pulls/${number}`, undefined, "pull request lookup");
  if (!data || typeof data !== "object" || data.number !== number || typeof data.id !== "number") {
    throw new Error("github pull request lookup: the response did not confirm the requested pull request");
  }
  if (!data.head || typeof data.head.ref !== "string" || !isCommitOid(data.head.sha) ||
      !data.base || typeof data.base.ref !== "string" || !isCommitOid(data.base.sha)) {
    throw new Error("github pull request lookup: the response did not confirm the pull request's head and base");
  }
  const body = typeof data.body === "string" ? data.body : "";
  return {
    id: data.id,
    number: data.number,
    url: data.html_url,
    title: typeof data.title === "string" ? data.title : "",
    body,
    body_sha256: await sha256Hex(body),
    state: data.state,
    draft: data.draft === true,
    merged: !!data.merged_at,
    merged_at: data.merged_at || null,
    mergeable: typeof data.mergeable === "boolean" ? data.mergeable : null,
    mergeable_state: typeof data.mergeable_state === "string" ? data.mergeable_state : null,
    head: { ref: data.head.ref, sha: data.head.sha },
    base: { ref: data.base.ref, sha: data.base.sha },
    labels: readLabelNames(data, "pull request lookup"),
    assignees: readAssigneeLogins(data, "pull request lookup"),
    author: readAuthorLogin(data),
    additions: typeof data.additions === "number" ? data.additions : null,
    deletions: typeof data.deletions === "number" ? data.deletions : null,
    changed_files: typeof data.changed_files === "number" ? data.changed_files : null,
    created_at: data.created_at || null,
    updated_at: data.updated_at || null,
    closed_at: data.closed_at || null,
  };
}

// The comment operations share one per-call external budget. Other tools are unchanged.
const COMMENT_REQUEST_LIMIT = 50;
const COMMENT_BATCH_LIMIT = 10;
const COMMENT_NODE_QUERY = "query($id: ID!) { node(id: $id) { __typename ... on IssueComment { id repository { nameWithOwner } pullRequest { id number } author { __typename login ... on Bot { databaseId } } isMinimized minimizedReason viewerCanMinimize viewerCanUnminimize } } }";
const COMMENT_STATE_QUERY = "query($ids: [ID!]!) { nodes(ids: $ids) { __typename ... on IssueComment { id repository { nameWithOwner } issue { number } pullRequest { number } isMinimized minimizedReason } } }";
const COMMENT_MINIMIZE = "mutation($id: ID!) { minimizeComment(input: { subjectId: $id, classifier: RESOLVED }) { minimizedComment { __typename ... on IssueComment { id isMinimized minimizedReason } } } }";
const COMMENT_UNMINIMIZE = "mutation($id: ID!) { unminimizeComment(input: { subjectId: $id }) { unminimizedComment { __typename ... on IssueComment { id isMinimized minimizedReason } } } }";

function sameAscii(a, b) {
  return typeof a === "string" && typeof b === "string" && !/[^\x20-\x7e]/.test(a) &&
    !/[^\x20-\x7e]/.test(b) && a.toLowerCase() === b.toLowerCase();
}
function validCommentNodeId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\s\p{Cc}]/u.test(value);
}
function commentInput(args) {
  const { repo, number, comments, task_id } = args || {};
  const exactKeys = (obj, keys) => obj && typeof obj === "object" && !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length && keys.every(key => Object.hasOwn(obj, key));
  const positive = n => Number.isSafeInteger(n) && n > 0;
  if (!exactKeys(args, ["repo", "number", "comments", "task_id"]) || typeof repo !== "string" ||
      !positive(number) || !Array.isArray(comments) || comments.length < 1 || comments.length > COMMENT_BATCH_LIMIT ||
      typeof task_id !== "string" || !task_id.trim() || task_id.length > 128 || /[\p{Cc}\u2028\u2029]/u.test(task_id)) {
    throw new Error("invalid comment batch (required repo, number, 1..10 comments and single-line task_id)");
  }
  const ids = new Set(), nodes = new Set();
  for (const c of comments) {
    if (!exactKeys(c, ["id", "node_id", "expected_author"]) || !positive(c.id) || !validCommentNodeId(c.node_id) ||
        typeof c.expected_author !== "string" || !/^[A-Za-z0-9-]{1,95}\[[Bb][Oo][Tt]\]$(?![\s\S])/.test(c.expected_author) ||
        c.expected_author.length > 100 || ids.has(c.id) || nodes.has(c.node_id)) {
      throw new Error("invalid or duplicate comment identity (expected REST bot login)");
    }
    ids.add(c.id);
    nodes.add(c.node_id);
  }
  return args;
}

// Never return/log a raw upstream response or follow a redirect on these routes.
async function commentFetch(budget, path, opts) {
  if (budget.stop || budget.remaining <= 0) return { sent: false, stop: "BUDGET_OR_STOP" };
  budget.remaining--;
  try {
    const res = await fetch(`https://api.github.com${path}`, { ...opts, redirect: "manual" });
    const header = name => res.headers?.get(name) ?? null;
    let data;
    try { data = await res.json(); } catch { /* malformed response */ }
    const errors = Array.isArray(data?.errors) ? data.errors : [];
    const globalError = /rate[_ -]?limit|bad credentials|authentication required|requires authentication|must authenticate/i;
    const globalTypes = ["RATE_LIMITED", "UNAUTHENTICATED", "UNAUTHORIZED"];
    const limited = res.status === 401 || res.status === 429 || header("retry-after") !== null ||
      errors.some(e => globalTypes.includes(e?.type) || globalTypes.includes(e?.extensions?.code) || globalError.test(e?.message || "")) ||
      globalError.test(data?.message || "");
    const stop = limited ? "GLOBAL_FAILURE" : header("x-ratelimit-remaining") === "0" ? "REMAINING_ZERO" : null;
    if (stop) budget.stop = true;
    return { sent: true, ok: res.ok, status: res.status, data, stop };
  } catch {
    budget.stop = true;
    return { sent: true, stop: "COMMUNICATION_FAILED" };
  }
}

async function commentRequest(budget, path, query, variables) {
  if (budget.expiresAt - Date.now() <= 120000) {
    budget.stop = true;
    return { sent: false, stop: "TOKEN_REFRESH_REQUIRED" };
  }
  const headers = { Authorization: `Bearer ${budget.token}`, Accept: "application/vnd.github+json", "User-Agent": "github-poster-mcp" };
  if (query) headers["Content-Type"] = "application/json";
  return commentFetch(budget, path, query
    ? { method: "POST", headers, body: JSON.stringify({ query, variables }) }
    : { method: "GET", headers });
}
function graphData(response) {
  const data = response.data;
  return response.ok && data && (data.errors === undefined || Array.isArray(data.errors) && data.errors.length === 0)
    ? data.data : null;
}
function commentState(node) {
  return typeof node?.isMinimized === "boolean" && (node.minimizedReason === null || typeof node.minimizedReason === "string")
    ? { isMinimized: node.isMinimized, minimizedReason: node.minimizedReason } : null;
}
function commentOnPr(node, c, repo, number, pr, rest) {
  return node?.__typename === "IssueComment" && node.id === c.node_id && sameAscii(node.repository?.nameWithOwner, repo) &&
    node.pullRequest?.id === pr.node_id && node.pullRequest.number === number && node.author?.__typename === "Bot" &&
    typeof node.author.login === "string" && sameAscii(node.author.login + "[bot]", rest.user.login) && Number.isSafeInteger(node.author.databaseId) &&
    node.author.databaseId > 0 && node.author.databaseId === rest.user.id && commentState(node);
}
function commentRestMatches(rest, c, repo, number) {
  return rest?.id === c.id && rest.node_id === c.node_id &&
    sameAscii(rest.issue_url, `https://api.github.com/repos/${repo}/issues/${number}`) &&
    rest.user?.type === "Bot" && Number.isSafeInteger(rest.user.id) && rest.user.id > 0 &&
    sameAscii(rest.user.login, c.expected_author);
}

async function toolMinimizeComments(env, args, props, minimize) {
  const { repo: requestedRepo, number, comments, task_id } = commentInput(args);
  const budget = { remaining: COMMENT_REQUEST_LIMIT, stop: false };
  const repo = await requireAllowedRepo(env, requestedRepo, budget);
  const prResponse = await commentRequest(budget, `/repos/${repo}/pulls/${number}`);
  const pr = prResponse.data;
  if (!prResponse.ok || prResponse.stop || pr?.number !== number || !validCommentNodeId(pr.node_id) ||
      !sameAscii(pr.base?.repo?.full_name, repo)) throw new Error("PR identity or authorization not confirmed");
  // Reserve REST + query + mutation + possible readback for every item before any mutation.
  if (budget.remaining < comments.length * 4) throw new Error("comment batch exceeds external request budget");
  const operation = minimize ? "minimize" : "unminimize";
  const results = [];
  let lastMutation = null;
  for (const [index, c] of comments.entries()) {
    let before = null;
    const result = (ok, changed, reason, state = null) => ({
      index, id: c.id, node_id: c.node_id, ok, changed,
      isMinimized: state?.isMinimized ?? null, minimizedReason: state?.minimizedReason ?? null, reason,
    });
    const process = async () => {
      if (budget.stop) return result(false, false, "NOT_ATTEMPTED");
      // Wait before the REST/GraphQL identity and state recheck, not after it.
      if (lastMutation !== null) {
        const wait = lastMutation + 1000 - Date.now();
        if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      }
      const restResponse = await commentRequest(budget, `/repos/${repo}/issues/comments/${c.id}`);
      const rest = restResponse.data;
      if (restResponse.stop || restResponse.status >= 500 || (restResponse.status >= 300 && restResponse.status < 400) ||
          (!restResponse.ok && ![403, 404].includes(restResponse.status)) || !rest || typeof rest !== "object") {
        budget.stop = true;
        return result(false, false, "NOT_ATTEMPTED");
      }
      if (!restResponse.ok || !commentRestMatches(rest, c, repo, number)) return result(false, false, "TARGET_NOT_CONFIRMED");
      const readNode = () => commentRequest(budget, "/graphql", COMMENT_NODE_QUERY, { id: c.node_id });
      const queried = await readNode();
      const data = graphData(queried);
      const statusAllowed = queried.status === 200 || [403, 404].includes(queried.status);
      const rawData = queried.data?.data;
      const errorsBeforeWrite = queried.data?.errors;
      // A partial node or unexpected HTTP status is not a confirmed per-item refusal.
      const noNodeData = queried.status === 200 ? rawData?.node === null
        : rawData === undefined || rawData === null || rawData?.node === null;
      const refused = noNodeData &&
        ((Array.isArray(errorsBeforeWrite) && errorsBeforeWrite.length > 0 &&
          errorsBeforeWrite.every(e => ["FORBIDDEN", "NOT_FOUND"].includes(e?.type))) ||
          ([403, 404].includes(queried.status) && errorsBeforeWrite === undefined &&
            typeof queried.data?.message === "string"));
      const complete = queried.status === 200 && data && Object.hasOwn(data, "node") &&
        (data.node === null || typeof data.node === "object" && !Array.isArray(data.node));
      if (queried.stop || !statusAllowed || (!refused && !complete)) {
        budget.stop = true;
        return result(false, false, "NOT_ATTEMPTED");
      }
      const node = data?.node;
      if (!commentOnPr(node, c, repo, number, pr, rest)) return result(false, false, "TARGET_NOT_CONFIRMED");
      before = commentState(node);
      // Idempotent no-ops and protected categories precede permission checks.
      if (node.isMinimized === minimize) return result(true, false, "NO_CHANGE", before);
      if (!minimize && !sameAscii(node.minimizedReason, "resolved")) return result(false, false, "PROTECTED_REASON", before);
      if ((minimize ? node.viewerCanMinimize : node.viewerCanUnminimize) !== true) return result(false, false, "PERMISSION_DENIED", before);
      lastMutation = Date.now();
      const mutation = await commentRequest(budget, "/graphql", minimize ? COMMENT_MINIMIZE : COMMENT_UNMINIMIZE, { id: c.node_id });
      if (!mutation.sent) return result(false, false, "NOT_ATTEMPTED", before);
      const field = minimize ? "minimizeComment" : "unminimizeComment";
      const payload = graphData(mutation)?.[field]?.[minimize ? "minimizedComment" : "unminimizedComment"];
      // The final available rate-limit unit can be a confirmed success; stop only subsequent writes.
      if ((!mutation.stop || mutation.stop === "REMAINING_ZERO") && payload?.__typename === "IssueComment" &&
          payload.id === c.node_id && commentState(payload) && payload.isMinimized === minimize &&
          (!minimize || sameAscii(payload.minimizedReason, "resolved"))) {
        return result(true, true, "CHANGED", commentState(payload));
      }
      let observed = null;
      const errors = mutation.data?.errors;
      if (!mutation.stop && (mutation.ok || [403, 404].includes(mutation.status)) && mutation.data?.data?.[field] === null &&
          Array.isArray(errors) && errors.length > 0 && errors.every(e => ["FORBIDDEN", "NOT_FOUND"].includes(e?.type))) {
        const readback = await readNode();
        const actual = graphData(readback)?.node;
        if (commentOnPr(actual, c, repo, number, pr, rest)) {
          observed = commentState(actual);
          if (!readback.stop && observed.isMinimized === before.isMinimized && observed.minimizedReason === before.minimizedReason) {
            return result(false, false, "REJECTED", observed);
          }
        }
      }
      budget.stop = true;
      return result(null, null, "OUTCOME_UNKNOWN", observed);
    };
    const entry = await process();
    results.push(entry);
    const audit = { ts: new Date().toISOString(), agent: env.AGENT_NAME || "dot",
      tool: minimize ? "github_minimize_comments" : "github_unminimize_comments", repo, number, task_id, ...entry };
    await writeAudit(env, audit, props, c.id);
  }
  return { repo, number, operation, results, count: results.length,
    succeeded: results.filter(r => r.ok === true).length,
    failed: results.filter(r => r.ok === false && r.reason !== "NOT_ATTEMPTED").length,
    changed_count: results.filter(r => r.changed === true).length,
    unknown_count: results.filter(r => r.ok === null).length,
    not_attempted_count: results.filter(r => r.reason === "NOT_ATTEMPTED").length };
}

async function toolListIssueComments(env, args, props) {
  const { repo: requestedRepo, number } = args || {};
  const budget = { remaining: COMMENT_REQUEST_LIMIT, stop: false };
  const repo = await requireAllowedRepo(env, requestedRepo, budget);
  requireNumber(number);
  const limit = args && args.limit !== undefined ? args.limit : 30;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("limit must be an integer of 1..100");
  }
  // コメント一覧 API は古い順 (昇順) 固定で、sort / direction パラメータは
  // 効かない。そのため直近 limit 件を取るには全ページを昇順にたどって集め、
  // 末尾から切り出す。返却は会話の流れどおり時系列順 (古い順) のまま。
  // 総数 (total_count) と、古い側を切り捨てたか (truncated) を明示する。
  // 本文が上限を超えるコメントは切り詰め、切り詰めた旨 (body_truncated) を示す。
  const PER_PAGE = 100;
  const MAX_PAGES = 100;
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const response = await commentRequest(budget, `/repos/${repo}/issues/${number}/comments?per_page=${PER_PAGE}&page=${page}`);
    if (!response.ok) throw new Error("github comment list lookup: incomplete REST pagination or request failure");
    const data = response.data;
    if (!Array.isArray(data)) throw new Error("github comment list lookup: the response was not a list");
    for (const c of data) {
      if (!c || typeof c.id !== "number") {
        throw new Error("github comment list lookup: the response included an entry without a valid id");
      }
      const rawBody = typeof c.body === "string" ? c.body : "";
      const bodyTruncated = rawBody.length > MAX_COMMENT_BODY_CHARS;
      all.push({
        id: c.id,
        node_id: validCommentNodeId(c.node_id) ? c.node_id : null,
        isMinimized: null,
        minimizedReason: null,
        url: c.html_url || null,
        author: readAuthorLogin(c),
        created_at: c.created_at || null,
        updated_at: c.updated_at || null,
        body: bodyTruncated ? rawBody.slice(0, MAX_COMMENT_BODY_CHARS) : rawBody,
        body_truncated: bodyTruncated,
      });
    }
    if (data.length < PER_PAGE) break;
    if (page === MAX_PAGES) {
      throw new Error("github comment list lookup: the comment list exceeded the maximum number of pages");
    }
  }
  const comments = all.slice(-limit);
  // Best-effort enrichment of returned records only; never lose the complete REST list.
  const toCheck = comments.filter(c => c.node_id && all.filter(other => other.node_id === c.node_id).length === 1);
  for (let i = 0; i < toCheck.length && !budget.stop && budget.remaining > 0; i += 20) {
    const batch = toCheck.slice(i, i + 20);
    const response = await commentRequest(budget, "/graphql", COMMENT_STATE_QUERY, { ids: batch.map(c => c.node_id) });
    const nodes = (!response.stop || response.stop === "REMAINING_ZERO") ? graphData(response)?.nodes : null;
    if (!Array.isArray(nodes) || nodes.length !== batch.length) continue;
    for (const [index, c] of batch.entries()) {
      const node = nodes[index];
      if (node?.__typename === "IssueComment" && node.id === c.node_id && sameAscii(node.repository?.nameWithOwner, repo) &&
          (node.pullRequest ? node.pullRequest.number === number : node.issue?.number === number) && commentState(node)) {
        Object.assign(c, commentState(node));
      }
    }
  }
  return { number, count: comments.length, total_count: all.length, truncated: all.length > comments.length, limit, comments };
}

async function toolGetPullRequestChecks(env, args, props) {
  const { repo: requestedRepo, number } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireNumber(number);
  const pr = await githubRequest(env, "GET", `/repos/${repo}/pulls/${number}`, undefined, "pull request lookup");
  if (!pr || typeof pr !== "object" || pr.number !== number || !pr.head || !isCommitOid(pr.head.sha)) {
    throw new Error("github pull request checks: the response did not confirm the pull request's head");
  }
  const headSha = pr.head.sha;
  const runsData = await githubRequest(env, "GET", `/repos/${repo}/commits/${headSha}/check-runs?per_page=100`, undefined, "check runs lookup");
  if (!runsData || !Array.isArray(runsData.check_runs)) {
    throw new Error("github check runs lookup: the response did not include a check run list");
  }
  const checkRuns = runsData.check_runs.map((r) => {
    if (!r || typeof r.name !== "string" || typeof r.status !== "string") {
      throw new Error("github check runs lookup: the response included an invalid check run entry");
    }
    return { name: r.name, status: r.status, conclusion: typeof r.conclusion === "string" ? r.conclusion : null };
  });
  // check runs は先頭 100 件までしか取得しない。総数 (total_count) と突き合わせ、
  // 切り詰めた場合は黙らず check_runs_truncated で示す。総数が確認できない応答は拒否する。
  const checkRunsTotal = runsData.total_count;
  if (!Number.isInteger(checkRunsTotal) || checkRunsTotal < 0 || checkRunsTotal < checkRuns.length) {
    throw new Error("github check runs lookup: the response did not confirm the total number of check runs");
  }
  const checkRunsTruncated = checkRunsTotal > checkRuns.length;
  const statusData = await githubRequest(env, "GET", `/repos/${repo}/commits/${headSha}/status?per_page=100`, undefined, "combined status lookup");
  if (!statusData || typeof statusData.sha !== "string" ||
      statusData.sha.toLowerCase() !== headSha.toLowerCase() || !Array.isArray(statusData.statuses)) {
    throw new Error("github combined status lookup: the response did not confirm the requested commit and its statuses");
  }
  const statuses = statusData.statuses.map((s) => {
    if (!s || typeof s.context !== "string" || typeof s.state !== "string") {
      throw new Error("github combined status lookup: the response included an invalid status entry");
    }
    return { context: s.context, state: s.state };
  });
  // statuses は先頭 100 件までしか取得しない。check runs と同じく総数
  // (total_count) と突き合わせ、切り詰めた場合は statuses_truncated で示す。
  // 総数が確認できない応答は拒否する。なお combined state は従来型の
  // commit status だけを集約したもので、check runs 全体を表すわけではない。
  const statusesTotal = statusData.total_count;
  if (!Number.isInteger(statusesTotal) || statusesTotal < 0 || statusesTotal < statuses.length) {
    throw new Error("github combined status lookup: the response did not confirm the total number of statuses");
  }
  const statusesTruncated = statusesTotal > statuses.length;
  return {
    number,
    head_sha: headSha,
    state: typeof statusData.state === "string" ? statusData.state : null,
    check_runs: checkRuns,
    check_runs_total_count: checkRunsTotal,
    check_runs_truncated: checkRunsTruncated,
    statuses,
    statuses_total_count: statusesTotal,
    statuses_truncated: statusesTruncated,
  };
}

function requireRefName(value, name) {
  if (typeof value !== "string" || value.length === 0 || value.length > 255 || /[\s\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`${name} must be a string of 1..255 chars without whitespace or control characters`);
  }
}

function base64ToBytes(content) {
  const bin = atob(content.replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function gitBlobSha1Hex(bytes) {
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const full = new Uint8Array(header.length + bytes.length);
  full.set(header);
  full.set(bytes, header.length);
  const digest = await crypto.subtle.digest("SHA-1", full);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function toolGetFileContents(env, args, props) {
  const { repo: requestedRepo, path } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireRepoPath(path, "path");
  let ref = null;
  if (args && args.ref !== undefined) {
    requireRefName(args.ref, "ref");
    ref = args.ref;
  }
  // パスはセグメントごとにエンコードする (ブランチ名と同じ扱い)。
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
  const data = await githubRequest(env, "GET", `/repos/${repo}/contents/${encodedPath}${query}`, undefined, "file contents lookup");
  if (Array.isArray(data)) {
    // ディレクトリ: ファイル内容ではなくエントリの一覧だけを返す。
    const entries = data.map((e) => {
      if (!e || typeof e.name !== "string" || typeof e.path !== "string" || typeof e.type !== "string") {
        throw new Error("github file contents lookup: the response included an invalid directory entry");
      }
      return { name: e.name, path: e.path, type: e.type };
    });
    // ディレクトリ一覧 API は 1 ディレクトリ最大 1,000 件までしか返さない。
    // 1,000 件に達した場合は欠けている可能性を entries_truncated で示す
    // (ほかのツールの *_truncated 表現に合わせる)。
    return { path, ref, type: "dir", entries, entries_truncated: entries.length >= 1000 };
  }
  if (!data || typeof data !== "object" || typeof data.type !== "string") {
    throw new Error("github file contents lookup: the response did not confirm the requested path");
  }
  if (data.type === "symlink") {
    return { path, ref, type: "symlink", target: typeof data.target === "string" ? data.target : null, sha: typeof data.sha === "string" ? data.sha : null };
  }
  if (data.type === "submodule") {
    return { path, ref, type: "submodule", sha: typeof data.sha === "string" ? data.sha : null, submodule_git_url: typeof data.submodule_git_url === "string" ? data.submodule_git_url : null };
  }
  if (data.type !== "file") {
    throw new Error(`github file contents lookup: unsupported entry type: ${data.type}`);
  }
  if (data.path !== path) {
    // Contents API はシンボリックリンクを解決し、リンク先の内容をリンク先の
    // パスで返すことがある。応答のパスが要求パスと一致しない内容は、要求
    // パスの正確な結果として扱わず、解決先パスを示して内容を返さない。
    // path が要求パスと同じまま返る解決形は、後段の blob SHA-1 照合で検出する。
    return {
      path, ref, type: "file",
      resolved_path: typeof data.path === "string" ? data.path : null,
      sha: typeof data.sha === "string" ? data.sha : null,
      content: null,
      content_omitted_reason: "the contents API resolved the requested path to a different path (for example through a symlink), so the content is not returned as the requested path's content",
    };
  }
  if (typeof data.size !== "number") {
    throw new Error("github file contents lookup: the response did not include the file size");
  }
  const base = { path, ref, type: "file", size: data.size, sha: typeof data.sha === "string" ? data.sha : null };
  if (data.size > MAX_FILE_CONTENT_BYTES) {
    // 上限超過のファイルは内容を返さず、その旨だけを返す。
    return { ...base, content: null, content_omitted_reason: `the file exceeds the ${MAX_FILE_CONTENT_BYTES}-byte limit for content reads` };
  }
  if (data.encoding !== "base64" || typeof data.content !== "string") {
    // Contents API は大きなファイルで encoding: "none" と空の内容を返す。
    return { ...base, content: null, content_omitted_reason: "the contents API did not return the file content (the file may be too large)" };
  }
  const bytes = base64ToBytes(data.content);
  if (bytes.includes(0)) {
    // NUL バイトを含む内容はバイナリとみなし、内容は返さない。
    return { ...base, binary: true, content: null, content_omitted_reason: "the file appears to be binary" };
  }
  // シンボリックリンク解決の検出: GitHub はリンク先が通常ファイルの場合、
  // path に要求パスをそのまま入れ、size / content はリンク先のものを返し、
  // sha にはリンク自身の blob の SHA を入れる。そのため path の一致では
  // 見分けられない。デコード前の生バイトから Git blob の SHA-1 を計算し、
  // 応答 sha と一致しなければ、その内容は要求パス自身の内容ではない
  // (リンク先の内容など) として返さない。sha が確認できない場合も返さない。
  if (typeof data.sha !== "string" || (await gitBlobSha1Hex(bytes)) !== data.sha.toLowerCase()) {
    return {
      ...base, resolved_path: null, content: null,
      content_omitted_reason: "the contents API returned content whose Git blob SHA-1 does not match the response sha (for example because the requested path is a symlink and the content belongs to its target), so the content is not returned as the requested path's content",
    };
  }
  // テキストデコードで内容が無警告に変わらないようにする: BOM は保持し
  // (ignoreBOM: true)、UTF-8 としてデコードできない場合は置換文字で
  // ごまかさず、理由を付けて内容を省く (fatal: true)。
  let content;
  try {
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { ...base, content: null, content_omitted_reason: "the file content is not valid UTF-8, so the content is not returned (decoding it would silently alter the content)" };
  }
  return { ...base, content };
}

async function toolGetBranch(env, args, props) {
  const { repo: requestedRepo, branch } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requireBranchName(branch, "branch");
  const sha = await getRefShaOrNull(env, repo, branch);
  if (!sha) throw new Error(`branch not found: ${branch}`);
  return { repo, branch, oid: sha };
}

// ---- Actions の実行状況とログ (読み取り専用) ----
// muse Worker と同じ設計 (.dotfiles Issue #511): CI の失敗調査に使う
// 読み取り専用ツール群。書き込みは一切行わず、GitHub API の呼び出しは
// すべて GET のみ (ログ取得のリダイレクト追随を含む) で、監査ログは
// 書かない。応答は対象そのものであること (run / ジョブの ID、
// リポジトリ名) を確認してから整形して返し、確認できない応答は
// エラーにする。
// ログ本文の読み取り上限。超過分は末尾側を返す (CI 失敗の原因は
// ログの末尾に出ることが多いため)。
const MAX_JOB_LOG_BYTES = 256 * 1024;

function requirePositiveId(value, name) {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
}

function readWorkflowRunSummary(data, what) {
  if (!data || typeof data !== "object" || typeof data.id !== "number" ||
      typeof data.status !== "string" || !isCommitOid(data.head_sha)) {
    throw new Error(`github ${what}: the response did not confirm the workflow run`);
  }
  return {
    id: data.id,
    workflow_id: typeof data.workflow_id === "number" ? data.workflow_id : null,
    name: typeof data.name === "string" ? data.name : null,
    status: data.status,
    conclusion: typeof data.conclusion === "string" ? data.conclusion : null,
    head_branch: typeof data.head_branch === "string" ? data.head_branch : null,
    head_sha: data.head_sha,
    event: typeof data.event === "string" ? data.event : null,
    run_number: typeof data.run_number === "number" ? data.run_number : null,
    run_attempt: typeof data.run_attempt === "number" ? data.run_attempt : null,
    created_at: data.created_at || null,
    updated_at: data.updated_at || null,
    url: data.html_url || null,
  };
}

async function toolListWorkflowRuns(env, args, props) {
  const { repo: requestedRepo } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  const limit = args && args.limit !== undefined ? args.limit : 30;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("limit must be an integer of 1..100");
  }
  // 一覧 API は新しい順に返す。直近 limit 件だけを 1 回の照会で取り、
  // 総数 (total_count) と突き合わせて、欠けた場合は truncated で示す
  // (履歴全体をページングして集めることはしない)。
  const params = new URLSearchParams({ per_page: String(limit) });
  if (args && args.branch !== undefined) {
    requireBranchName(args.branch, "branch");
    params.set("branch", args.branch);
  }
  if (args && args.status !== undefined) {
    if (typeof args.status !== "string" || args.status.length > 32 || !/^[a-z_]+$/.test(args.status)) {
      throw new Error("status must be a workflow run status or conclusion (lowercase letters and underscores, at most 32 chars)");
    }
    params.set("status", args.status);
  }
  const data = await githubRequest(env, "GET", `/repos/${repo}/actions/runs?${params.toString()}`, undefined, "workflow runs lookup");
  if (!data || !Array.isArray(data.workflow_runs)) {
    throw new Error("github workflow runs lookup: the response did not include a workflow run list");
  }
  const total = data.total_count;
  if (!Number.isInteger(total) || total < 0 || total < data.workflow_runs.length) {
    throw new Error("github workflow runs lookup: the response did not confirm the total number of workflow runs");
  }
  const runs = data.workflow_runs.map((r) => readWorkflowRunSummary(r, "workflow runs lookup"));
  return { repo, count: runs.length, total_count: total, truncated: total > runs.length, limit, workflow_runs: runs };
}

function readWorkflowJob(data, runId, what) {
  if (!data || typeof data !== "object" || typeof data.id !== "number" || data.run_id !== runId ||
      typeof data.name !== "string" || typeof data.status !== "string") {
    throw new Error(`github ${what}: the response included an invalid job entry`);
  }
  const stepsRaw = data.steps === undefined ? [] : data.steps;
  if (!Array.isArray(stepsRaw)) {
    throw new Error(`github ${what}: the response included an invalid step list`);
  }
  const steps = stepsRaw.map((s) => {
    if (!s || typeof s.name !== "string" || typeof s.status !== "string") {
      throw new Error(`github ${what}: the response included an invalid step entry`);
    }
    return {
      number: typeof s.number === "number" ? s.number : null,
      name: s.name,
      status: s.status,
      conclusion: typeof s.conclusion === "string" ? s.conclusion : null,
    };
  });
  return {
    id: data.id,
    run_id: data.run_id,
    name: data.name,
    status: data.status,
    conclusion: typeof data.conclusion === "string" ? data.conclusion : null,
    started_at: data.started_at || null,
    completed_at: data.completed_at || null,
    steps,
  };
}

async function toolGetWorkflowRun(env, args, props) {
  const { repo: requestedRepo, run_id } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requirePositiveId(run_id, "run_id");
  const data = await githubRequest(env, "GET", `/repos/${repo}/actions/runs/${run_id}`, undefined, "workflow run lookup");
  if (!data || typeof data !== "object" || data.id !== run_id) {
    throw new Error("github workflow run lookup: the response did not confirm the requested workflow run");
  }
  if (!data.repository || data.repository.full_name !== repo) {
    throw new Error("github workflow run lookup: the response did not confirm the requested repository");
  }
  const run = readWorkflowRunSummary(data, "workflow run lookup");
  const jobsData = await githubRequest(env, "GET", `/repos/${repo}/actions/runs/${run_id}/jobs?per_page=100`, undefined, "workflow run jobs lookup");
  if (!jobsData || !Array.isArray(jobsData.jobs)) {
    throw new Error("github workflow run jobs lookup: the response did not include a job list");
  }
  const jobsTotal = jobsData.total_count;
  if (!Number.isInteger(jobsTotal) || jobsTotal < 0 || jobsTotal < jobsData.jobs.length) {
    throw new Error("github workflow run jobs lookup: the response did not confirm the total number of jobs");
  }
  const jobs = jobsData.jobs.map((j) => readWorkflowJob(j, run_id, "workflow run jobs lookup"));
  return { repo, run, jobs, jobs_total_count: jobsTotal, jobs_truncated: jobsTotal > jobs.length };
}

// ジョブログの取得。GitHub API は署名付き URL へのリダイレクトを返すため、
// リダイレクトは自動追随させず、認証付きリクエストは API 側だけに送り、
// 署名付き URL へは認証情報を付けずに取得する。再リダイレクトは追わない。
async function fetchJobLogBytes(env, repo, jobId) {
  const token = await getInstallationToken(env);
  let res;
  try {
    res = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${jobId}/logs`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "github-poster-mcp" },
      redirect: "manual",
    });
  } catch (e) {
    throw new Error(`github job log lookup: the request failed (${e.message})`);
  }
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers && typeof res.headers.get === "function" ? res.headers.get("Location") : null;
    if (!location) throw new Error("github job log lookup: the redirect response did not include a download location");
    let parsed;
    try {
      parsed = new URL(location);
    } catch {
      throw new Error("github job log lookup: the redirect location was not a valid URL");
    }
    if (parsed.protocol !== "https:") throw new Error("github job log lookup: the redirect location was not https");
    try {
      res = await fetch(location, { redirect: "manual" });
    } catch (e) {
      throw new Error(`github job log lookup: the download failed (${e.message})`);
    }
    if (res.status >= 300 && res.status < 400) {
      throw new Error("github job log lookup: the download was redirected again; refusing to follow further redirects");
    }
  }
  if (!res.ok) {
    let detail = "";
    try {
      detail = String(await res.text()).slice(0, 300);
    } catch { /* 詳細が読めなくても失敗自体は報告する */ }
    throw new Error(`github job log lookup failed: ${res.status} ${detail}`);
  }
  return readJobLogTail(res);
}
// ログ本体をストリーミングで読み、メモリに保持するのは末尾ウィンドウ
// (上限 MAX_JOB_LOG_BYTES バイト) だけにする。本体を全量メモリへ読むと、
// 大きなログで isolate のメモリ制限を超えて切り詰め結果すら返せなくなる
// ため避ける。あわせて全量について、NUL バイトの有無と UTF-8 の妥当性
// (TextDecoder の fatal をストリーミングモードで全チャンクに通す) を
// 確認し、末尾より前にある NUL や不正バイトも検出できるようにする
// (検証用デコーダの出力文字列は破棄する)。
// ストリームを持たない応答では arrayBuffer へフォールバックするが、
// 読み取ったバッファも分割して同じチャンク処理へ流し、意味論を同一に保つ。
async function readJobLogTail(res) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let tail = new Uint8Array(0);
  let totalBytes = 0;
  let hasNul = false;
  let utf8Valid = true;
  const processChunk = (chunk) => {
    if (!chunk || chunk.length === 0) return;
    totalBytes += chunk.length;
    if (!hasNul && chunk.includes(0)) hasNul = true;
    if (utf8Valid) {
      try {
        decoder.decode(chunk, { stream: true });
      } catch {
        utf8Valid = false;
      }
    }
    if (chunk.length >= MAX_JOB_LOG_BYTES) {
      tail = chunk.slice(chunk.length - MAX_JOB_LOG_BYTES);
    } else if (tail.length + chunk.length > MAX_JOB_LOG_BYTES) {
      const merged = new Uint8Array(MAX_JOB_LOG_BYTES);
      const keepFromTail = MAX_JOB_LOG_BYTES - chunk.length;
      merged.set(tail.subarray(tail.length - keepFromTail), 0);
      merged.set(chunk, keepFromTail);
      tail = merged;
    } else {
      const merged = new Uint8Array(tail.length + chunk.length);
      merged.set(tail, 0);
      merged.set(chunk, tail.length);
      tail = merged;
    }
  };
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      processChunk(value);
    }
  } else {
    const buf = new Uint8Array(await res.arrayBuffer());
    const FALLBACK_CHUNK_BYTES = 64 * 1024;
    for (let off = 0; off < buf.length; off += FALLBACK_CHUNK_BYTES) {
      processChunk(buf.subarray(off, off + FALLBACK_CHUNK_BYTES));
    }
  }
  if (utf8Valid) {
    // 末尾でマルチバイト文字が途切れている場合も不正として検出する。
    try {
      decoder.decode();
    } catch {
      utf8Valid = false;
    }
  }
  return { tail, totalBytes, hasNul, utf8Valid };
}


async function toolGetWorkflowJobLog(env, args, props) {
  const { repo: requestedRepo, job_id } = args || {};
  const repo = await requireAllowedRepo(env, requestedRepo);
  requirePositiveId(job_id, "job_id");
  // ログ取得の前にジョブ自体を照会し、対象の同一性 (ID の一致) を確認する。
  const job = await githubRequest(env, "GET", `/repos/${repo}/actions/jobs/${job_id}`, undefined, "job lookup");
  if (!job || typeof job !== "object" || job.id !== job_id || typeof job.run_id !== "number") {
    throw new Error("github job lookup: the response did not confirm the requested job");
  }
  const result = await fetchJobLogBytes(env, repo, job_id);
  const base = {
    repo,
    job_id,
    run_id: job.run_id,
    job_name: typeof job.name === "string" ? job.name : null,
    job_status: typeof job.status === "string" ? job.status : null,
    job_conclusion: typeof job.conclusion === "string" ? job.conclusion : null,
    total_bytes: result.totalBytes,
  };
  if (result.hasNul) {
    // NUL バイトを含む内容はバイナリとみなし、内容は返さない。
    // NUL の有無はログ全量に対して確認済み (末尾より前も含む)。
    return { ...base, binary: true, log: null, log_omitted_reason: "the job log appears to be binary" };
  }
  if (!result.utf8Valid) {
    // 全量の UTF-8 検証で不正が見つかった場合は、置換文字でごまかさず
    // 理由を付けて内容を返さない (末尾より前の不正バイトも含む)。
    return { ...base, log: null, log_omitted_reason: "the job log is not valid UTF-8, so the log is not returned (decoding it would silently alter the content)" };
  }
  let slice = result.tail;
  let truncated = false;
  if (result.totalBytes > MAX_JOB_LOG_BYTES) {
    // 上限を超える場合は末尾側を返す。切り出しは行の境界に合わせ、
    // 途中から始まる行は落とす (文字の途中での切断も避けられる)。
    // 全量が妥当な UTF-8 であることを確認済みのため、行境界 (LF の直後)
    // は文字境界でもある。行境界に揃えられない場合は、先頭の継続バイト
    // (最大 3 バイト) だけを落として文字境界に合わせる。バイトを削って
    // デコードを再試行するようなことはしない (行境界の直後にある不正
    // バイトまで消えて、正常なテキストとして返り得るため)。
    truncated = true;
    const nl = slice.indexOf(0x0a);
    if (nl >= 0 && nl < slice.length - 1) {
      slice = slice.slice(nl + 1);
    } else {
      let drop = 0;
      while (drop < slice.length && drop < 3 && (slice[drop] & 0xc0) === 0x80) drop++;
      if (drop > 0) slice = slice.slice(drop);
    }
  }
  let log;
  try {
    log = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(slice);
  } catch {
    // 全量検証済みのため通常は到達しないが、防御的に理由を付けて省く。
    return { ...base, log: null, log_omitted_reason: "the job log is not valid UTF-8, so the log is not returned (decoding it would silently alter the content)" };
  }
  return { ...base, log, log_truncated: truncated, returned_bytes: slice.length };
}

// ---- 対応範囲の照会 (読み取り専用) ----
// 経路選択の前に、対象リポジトリと操作へこの Worker が対応しているかを
// 確認する。インストール対象を毎回照会し、監査ログは書かない。
async function toolGetCapabilities(env) {
  return {
    agent: env.AGENT_NAME || "dot",
    allowed_repos: [...(await installationRepos(env)).values()],
    tools: TOOLS.map((t) => t.name),
  };
}

const DECLARATION_PROPERTIES = {
  task_id: { type: "string", description: "task identifier recorded in the footer and the audit log" },
  implemented_by: { type: "string", description: "the AI that implemented the work" },
  involved_ais: { type: "array", items: { type: "string" }, description: "all AIs involved, including delegates" },
};

const TOOLS = [{
  name: "github_post_comment",
  description: "Post a comment to a GitHub issue or pull request as this agent's GitHub App bot. repo must be in the GitHub App installation.",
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
  name: "github_create_issue",
  description: "Create a GitHub issue as this agent's GitHub App bot. repo must be in the GitHub App installation. task_id and a declaration of all involved AIs are required; the tool appends them to the body as a fixed-format footer.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      title: { type: "string", description: "issue title" },
      body: { type: "string", description: "issue body (markdown); a footer with task_id and the AI declaration is appended automatically" },
      ...DECLARATION_PROPERTIES,
    },
    required: ["repo", "title", "body", "task_id", "implemented_by", "involved_ais"],
  },
}, {
  name: "github_create_pull_request",
  description: "Create a GitHub pull request as this agent's GitHub App bot. The pull request is always created as a draft (draft: true is fixed); this tool cannot create a ready-for-review pull request. repo must be in the GitHub App installation. base defaults to the repository's default branch. task_id and a declaration of all involved AIs are required; the tool appends them to the body as a fixed-format footer. This tool never merges, enables auto-merge, or creates/deletes branches.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      title: { type: "string", description: "pull request title" },
      body: { type: "string", description: "pull request body (markdown); a footer with task_id and the AI declaration is appended automatically" },
      head: { type: "string", description: "head branch in this repository (must already exist; use github_create_branch first if needed)" },
      base: { type: "string", description: "base branch (optional; defaults to the repository's default branch)" },
      ...DECLARATION_PROPERTIES,
    },
    required: ["repo", "title", "body", "head", "task_id", "implemented_by", "involved_ais"],
  },
}, {
  name: "github_create_commit",
  description: "Create a commit on an existing branch as this agent's GitHub App bot, via the GraphQL createCommitOnBranch mutation. The commit is authored by the bot and signed by GitHub (shown as Verified). repo must be in the GitHub App installation. Commits to the repository's default branch are rejected (branch names must be unqualified; refs/heads/... spellings are refused), and expected_head_oid (the branch's current head) is required so a moved branch fails instead of being overwritten. File contents are passed base64-encoded in additions (at most 1 MiB per file and 8 MiB total after decoding); only regular files are supported (executables and mode changes are rejected — use the conventional push path for those). For direct calls the Worker validates only what the request declares: it cannot detect a mode change relative to the branch's current tree, so mode changes must not be routed through this tool (compare the git trees before submitting; the Muse client performs that comparison but its authentication is Muse-specific). Co-Authored-By trailers are generated from involved_ais (entries must be in 'Name <email>' form; only the authoring bot itself, matched by its exact name and email, is excluded), and the message must not contain Co-Authored-By lines of its own. task_id and a declaration of all involved AIs are required.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      branch: { type: "string", description: "existing branch to commit on (must not be the default branch)" },
      message_headline: { type: "string", description: "commit message headline (single line, no Co-Authored-By lines)" },
      message_body: { type: "string", description: "commit message body (optional, no Co-Authored-By lines; trailers are appended automatically)" },
      expected_head_oid: { type: "string", description: "the branch's current head commit OID (40 hex chars); the commit fails if the branch has moved" },
      additions: {
        type: "array",
        description: "files to add or update",
        items: {
          type: "object",
          properties: {
            path: { type: "string", description: "repository-relative path" },
            contents: { type: "string", description: "file contents, base64-encoded" },
            mode: { type: "string", description: "optional; only 100644 (regular file) is accepted" },
          },
          required: ["path", "contents"],
        },
      },
      deletions: { type: "array", items: { type: "string" }, description: "repository-relative paths to delete" },
      ...DECLARATION_PROPERTIES,
      involved_ais: { type: "array", items: { type: "string" }, description: "all AIs involved, including delegates; each entry must be in 'Name <email>' form and becomes a Co-Authored-By trailer" },
    },
    required: ["repo", "branch", "message_headline", "task_id", "implemented_by", "involved_ais", "expected_head_oid"],
  },
}, {
  name: "github_create_branch",
  description: "Create a branch as this agent's GitHub App bot. repo must be in the GitHub App installation. The branch must not already exist and must not be the repository's default branch. from_ref is a branch name or a full commit OID to point the new branch at. Branch deletion is not supported. task_id is required.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      branch: { type: "string", description: "new branch name" },
      from_ref: { type: "string", description: "branch name or 40-char commit OID the new branch points at" },
      task_id: { type: "string", description: "task identifier recorded in the audit log" },
    },
    required: ["repo", "branch", "from_ref", "task_id"],
  },
}, {
  name: "github_update_issue_body",
  description: "Update the title and/or body of a GitHub issue as this agent's GitHub App bot. repo must be in the GitHub App installation. Precondition checks are mandatory: when body is given, expected_body_sha256 must be the lowercase SHA-256 hex of the current body; when title is given, expected_title_sha256 must be the lowercase SHA-256 hex of the current title. The update is refused when a hash does not match. If the current body carries the creation-time AI declaration footer, the new body must preserve that footer exactly; removing or altering it is refused. The target must be an issue (use github_update_pull_request_body for pull requests). The body cannot be set to an empty string; clearing the body is not supported.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      number: { type: "integer", description: "issue number" },
      title: { type: "string", description: "new title (optional; requires expected_title_sha256)" },
      body: { type: "string", description: "new body (markdown, optional; requires expected_body_sha256 and must preserve the declaration footer if present)" },
      expected_title_sha256: { type: "string", description: "lowercase SHA-256 hex of the current title (required when title is given)" },
      expected_body_sha256: { type: "string", description: "lowercase SHA-256 hex of the current body (required when body is given; the SHA-256 of an empty body if the body is empty)" },
      task_id: { type: "string", description: "optional task identifier recorded in the audit log" },
    },
    required: ["repo", "number"],
  },
}, {
  name: "github_update_pull_request_body",
  description: "Update the title and/or body of a GitHub pull request as this agent's GitHub App bot. repo must be in the GitHub App installation. Precondition checks are mandatory: when body is given, expected_body_sha256 must be the lowercase SHA-256 hex of the current body; when title is given, expected_title_sha256 must be the lowercase SHA-256 hex of the current title. The update is refused when a hash does not match. If the current body carries the creation-time AI declaration footer, the new body must preserve that footer exactly; removing or altering it is refused. The target must be a pull request (use github_update_issue_body for issues). The body cannot be set to an empty string; clearing the body is not supported.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      number: { type: "integer", description: "pull request number" },
      title: { type: "string", description: "new title (optional; requires expected_title_sha256)" },
      body: { type: "string", description: "new body (markdown, optional; requires expected_body_sha256 and must preserve the declaration footer if present)" },
      expected_title_sha256: { type: "string", description: "lowercase SHA-256 hex of the current title (required when title is given)" },
      expected_body_sha256: { type: "string", description: "lowercase SHA-256 hex of the current body (required when body is given; the SHA-256 of an empty body if the body is empty)" },
      task_id: { type: "string", description: "optional task identifier recorded in the audit log" },
    },
    required: ["repo", "number"],
  },
}, {
  name: "github_set_pull_request_draft",
  description: "Mark a GitHub pull request ready for review (draft: false) or convert it back to a draft (draft: true), as this agent's GitHub App bot. repo must be in the GitHub App installation. If the pull request is already in the requested state, nothing is changed and the result reports changed: false. This tool never merges or enables auto-merge.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      number: { type: "integer", description: "pull request number" },
      draft: { type: "boolean", description: "true to convert to a draft, false to mark ready for review" },
      task_id: { type: "string", description: "optional task identifier recorded in the audit log" },
    },
    required: ["repo", "number", "draft"],
  },
}, {
  name: "github_close_issue",
  description: "Close a GitHub issue as this agent's GitHub App bot. repo must be in the GitHub App installation. state_reason is completed (default) or not_planned. If the issue is already closed, nothing is changed and the result reports changed: false. Pull requests cannot be closed with this tool.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      number: { type: "integer", description: "issue number" },
      state_reason: { type: "string", enum: ["completed", "not_planned"], description: "close reason (default: completed)" },
      task_id: { type: "string", description: "optional task identifier recorded in the audit log" },
    },
    required: ["repo", "number"],
  },
}, {
  name: "github_update_comment",
  description: "Edit the body of a GitHub issue or pull request comment (issue comments only; review comments and review bodies are not supported) as this agent's GitHub App bot. Only comments posted by this agent's own bot can be edited; comments posted by anyone else are refused. repo must be in the GitHub App installation. expected_body_sha256 (the lowercase SHA-256 hex of the current comment body) is required, and the update is refused when it does not match.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      comment_id: { type: "integer", description: "issue comment ID" },
      body: { type: "string", description: "new comment body (markdown)" },
      expected_body_sha256: { type: "string", description: "lowercase SHA-256 hex of the current comment body (the SHA-256 of an empty body if the body is empty)" },
      task_id: { type: "string", description: "optional task identifier recorded in the audit log" },
    },
    required: ["repo", "comment_id", "body", "expected_body_sha256"],
  },
}, {
  name: "github_close_pull_request",
  description: "Close a GitHub pull request without merging it, as this agent's GitHub App bot. repo must be in the GitHub App installation. If the pull request is already closed, nothing is changed and the result reports changed: false. This tool never merges or enables auto-merge.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      number: { type: "integer", description: "pull request number" },
      task_id: { type: "string", description: "optional task identifier recorded in the audit log" },
    },
    required: ["repo", "number"],
  },
}, {
  name: "github_delete_branch",
  description: "Delete a branch as this agent's GitHub App bot. repo must be in the GitHub App installation. expected_oid (the branch's current head commit OID, 40 hex chars) is required. The deletion runs as a conditional update pinned to expected_oid, so if the branch's head has moved it is refused rather than deleting the moved head. The repository's default branch cannot be deleted. A branch that an open pull request uses as its head or base also cannot be deleted: deleting a head branch closes that pull request, and deleting a base branch affects the pull requests targeting it, so the tool checks for open pull requests using the branch and refuses when any exist. That check only lists pull requests in that repository: a pull request opened against a different repository that uses this branch as its head (possible in a fork network) is not detected, so deletion is refused for fork networks or unknown fork metadata. After deleting, the tool re-reads the ref and succeeds only when it is verifiably gone.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      branch: { type: "string", description: "branch to delete (unqualified name)" },
      expected_oid: { type: "string", description: "the branch's current head commit OID (40 hex chars)" },
      task_id: { type: "string", description: "optional task identifier recorded in the audit log" },
    },
    required: ["repo", "branch", "expected_oid"],
  },
}, {
  name: "github_add_labels",
  description: "Add labels to a GitHub issue or pull request as this agent's GitHub App bot. repo must be in the GitHub App installation. Every label name is checked against the repository's labels before anything is written: a name that does not exist in the repository is refused and is never created implicitly (the GitHub add-labels API itself may auto-create unknown names, so this tool does not rely on it to refuse). Labels already attached are idempotent: if every requested label is already attached, nothing changes and the result reports changed: false. The result includes the target's current label names.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      number: { type: "integer", description: "issue or PR number" },
      labels: { type: "array", items: { type: "string" }, description: "label names to add (each must already exist in the repository)" },
      task_id: { type: "string", description: "optional task identifier recorded in the audit log" },
    },
    required: ["repo", "number", "labels"],
  },
}, {
  name: "github_remove_label",
  description: "Remove one label from a GitHub issue or pull request as this agent's GitHub App bot. repo must be in the GitHub App installation. If the label is not attached to the target, nothing changes and the result reports changed: false. The result includes the target's remaining label names.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      number: { type: "integer", description: "issue or PR number" },
      label: { type: "string", description: "label name to remove" },
      task_id: { type: "string", description: "optional task identifier recorded in the audit log" },
    },
    required: ["repo", "number", "label"],
  },
}, {
  name: "github_create_label",
  description: "Create a label in a GitHub repository as this agent's GitHub App bot. repo must be in the GitHub App installation. color is a 6-digit hex string (a leading # is accepted and stripped). If a label with the same name already exists with the same color and description, nothing changes and the result reports created: false; if it exists with different attributes, the call is refused instead of overwriting it.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      name: { type: "string", description: "label name (1..50 chars)" },
      color: { type: "string", description: "6-digit hex color (a leading # is optional)" },
      description: { type: "string", description: "label description (optional, at most 100 chars)" },
      task_id: { type: "string", description: "optional task identifier recorded in the audit log" },
    },
    required: ["repo", "name", "color"],
  },
}, {
  name: "github_change_pull_request_base",
  description: "Change the base branch of an open GitHub pull request (for retargeting a stacked pull request) as this agent's GitHub App bot. repo must be in the GitHub App installation. expected_base (the pull request's current base branch) is required, and the change is refused when the current base does not match it, so a pull request whose base moved since it was read is never retargeted blindly. The new base branch must already exist in the repository, and the pull request's own head branch cannot be used as the new base. If the pull request already targets the new base, nothing changes and the result reports changed: false. Changing the base changes what the pull request is compared against, so its diff and mergeable state may change; the result includes the new base and the head branch.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      number: { type: "integer", description: "pull request number" },
      base: { type: "string", description: "new base branch (unqualified name; must already exist in the repository)" },
      expected_base: { type: "string", description: "the pull request's current base branch; the change is refused when it does not match" },
      task_id: { type: "string", description: "optional task identifier recorded in the audit log" },
    },
    required: ["repo", "number", "base", "expected_base"],
  },
}, {
  name: "github_merge_branch",
  description: "Merge one branch (head) into another branch (base) as this agent's GitHub App bot, for bringing upstream progress into a stacked pull request branch. repo must be in the GitHub App installation. The repository's default branch cannot be the merge target, and base and head must be different branches that both already exist. expected_base_oid (the base branch's current head commit OID) is required, and the merge is refused when the current base head does not match it. If the head branch is already merged into the base (an ancestor of it), nothing changes and the result reports changed: false. A merge conflict (409) is returned as a conflict and is never resolved automatically. The source is pinned to the head OID the tool read: the comparison uses that OID and the merge API is called with that OID as its head, so commits added to the source branch after the read are not merged. The base check is not atomic: the merge API does not accept an expected base OID, so if the base branch moves after the check, the merge is applied to the moved base head; the check only refuses a base that had already moved when it was read.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      base: { type: "string", description: "target branch to merge into (unqualified name; must not be the repository's default branch)" },
      head: { type: "string", description: "source branch to merge from (unqualified name)" },
      expected_base_oid: { type: "string", description: "the base branch's current head commit OID (40 hex chars); the merge is refused when it does not match" },
      task_id: { type: "string", description: "optional task identifier recorded in the audit log" },
    },
    required: ["repo", "base", "head", "expected_base_oid"],
  },
}, {
  name: "github_force_update_branch",
  description: "Force-update a branch's head to a commit that already exists in the repository, as this agent's GitHub App bot. Intended use: repointing a pull request branch at its rebased commits (the replacement commits must already exist in the repository; this tool only moves the branch head and creates no commits). This rewrites the branch's history: commits that were reachable only from the previous head may become unreachable, and the move may not be undoable. repo must be in the GitHub App installation. The repository's default branch cannot be force-updated. expected_oid (the branch's current head commit OID) is required, and the update is refused when the current head does not match it; the update itself also runs as a conditional update pinned to expected_oid, so a head that moved after the check is refused rather than overwritten. new_oid must name a commit that already exists in the repository; a target that cannot be confirmed stops the call before any write. If the branch already points at new_oid, nothing changes and the result reports changed: false. After updating, the tool re-reads the ref and succeeds only when the head verifiably matches new_oid.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      branch: { type: "string", description: "branch whose head is force-updated (unqualified name; must not be the repository's default branch)" },
      expected_oid: { type: "string", description: "the branch's current head commit OID (40 hex chars); the update is refused when it does not match" },
      new_oid: { type: "string", description: "the commit OID the branch head moves to (40 hex chars; must already exist in the repository)" },
      task_id: { type: "string", description: "optional task identifier recorded in the audit log" },
    },
    required: ["repo", "branch", "expected_oid", "new_oid"],
  },
}, {
  name: "github_get_issue",
  description: "Read a GitHub issue: state, title, body, labels, assignees, author, and timestamps, as this agent's GitHub App bot. Read-only (GET only, no audit log). repo must be in the GitHub App installation. The result includes body_sha256 (the lowercase SHA-256 hex of the body), which the body update tools require as their precondition. If the number belongs to a pull request, the call is refused; use github_get_pull_request instead.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      number: { type: "integer", description: "issue number" },
    },
    required: ["repo", "number"],
  },
}, {
  name: "github_get_pull_request",
  description: "Read a GitHub pull request: state, title, body, draft flag, head and base branches with their head OIDs, mergeable state, labels, assignees, author, and timestamps, as this agent's GitHub App bot. Read-only (GET only, no audit log). repo must be in the GitHub App installation. The result includes body_sha256 (the lowercase SHA-256 hex of the body), which the body update tools require as their precondition. mergeable may be null while GitHub is still computing it.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      number: { type: "integer", description: "pull request number" },
    },
    required: ["repo", "number"],
  },
}, ...["minimize", "unminimize"].map(operation => ({
  name: `github_${operation}_comments`,
  description: operation === "minimize"
    ? "Minimize 1..10 explicitly identified PR conversation bot comments, always as RESOLVED; already minimized comments are unchanged. Verify authorization and eligibility yourself. User comments, inline review comments, and ordinary issue comments are refused. Results are individual; do not retry unknown outcomes without checking GitHub."
    : "Unminimize 1..10 explicitly identified PR conversation bot comments currently minimized as RESOLVED, including those minimized by another tool. Already visible comments are unchanged. For rollback pass only changed=true or separately confirmed targets, not no-ops; provenance is not checked by this tool. Verify authorization and eligibility yourself. User, inline, ordinary issue and other-category comments are refused; check GitHub before retrying unknown outcomes.",
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      repo: { type: "string", description: "owner/name" },
      number: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "pull request number" },
      comments: { type: "array", minItems: 1, maxItems: COMMENT_BATCH_LIMIT, items: {
        type: "object", additionalProperties: false,
        properties: {
          id: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
          node_id: { type: "string", minLength: 1, maxLength: 256 },
          expected_author: { type: "string", pattern: "^[A-Za-z0-9-]+\\[[Bb][Oo][Tt]\\]$", maxLength: 100, description: "REST bot login including [bot]" },
        }, required: ["id", "node_id", "expected_author"],
      } },
      task_id: { type: "string", minLength: 1, maxLength: 128 },
    }, required: ["repo", "number", "comments", "task_id"],
  },
})), {
  name: "github_list_issue_comments",
  description: "List the most recent comments on a GitHub issue or pull request (the issue comments endpoint covers both), as this agent's GitHub App bot. Read-only (REST GET plus fixed GraphQL node query, no mutation or audit log). node_id is included; isMinimized and minimizedReason are null if unconfirmed. repo must be in the GitHub App installation. The comments endpoint always returns comments oldest first, so the Worker pages through all of them and keeps the most recent ones: limit (1..100, default 30) caps how many of the most recent comments are returned, in chronological order (oldest first). The result reports total_count and sets truncated: true when older comments were omitted. A comment body longer than 4000 chars is truncated and marked with body_truncated: true.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      number: { type: "integer", description: "issue or PR number" },
      limit: { type: "integer", description: "maximum number of recent comments to return (1..100, default 30)" },
    },
    required: ["repo", "number"],
  },
}, {
  name: "github_get_pull_request_checks",
  description: "Summarize the checks for a GitHub pull request's head commit, as this agent's GitHub App bot: the check runs (name, status, conclusion) and the combined commit status with its individual statuses (context, state). Read-only (GET only, no audit log). repo must be in the GitHub App installation. This is a summary only and never returns log text; use github_list_workflow_runs, github_get_workflow_run and github_get_workflow_job_log for workflow runs, jobs and job logs. Reading the summary itself uses the Checks and Commit statuses endpoints; whether the App token can read them without additional Checks / Commit statuses permissions has not been established (these endpoints can be read without authentication on public repositories), so it will be confirmed by measuring the deployed Worker after deployment and this description updated to match the result; if the App's permissions are insufficient, calls fail with a permission error. At most 100 check runs are returned: if the head commit has more, the result reports check_runs_total_count and sets check_runs_truncated: true instead of silently omitting the rest. The same applies to the combined status's individual statuses: at most 100 are returned, with statuses_total_count and statuses_truncated: true reporting any omission. The combined state aggregates legacy commit statuses only; it does not cover check runs.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      number: { type: "integer", description: "pull request number" },
    },
    required: ["repo", "number"],
  },
}, {
  name: "github_get_file_contents",
  description: "Read a file in a GitHub repository, as this agent's GitHub App bot. Read-only (GET only, no audit log). repo must be in the GitHub App installation. ref (branch, tag, or commit OID) is optional and defaults to the repository's default branch. Files larger than 262144 bytes (256 KiB) are reported with their size and sha but no content. Binary files (detected by a NUL byte) are reported as binary with no content. A directory path returns its entry list instead of content (at most 1000 entries; entries_truncated: true is reported when the list reaches 1000 and may be incomplete); symlinks and submodules return their target metadata. If the requested path itself resolves through a symlink, the contents API may return the target's content under the target's path (the result then reports resolved_path and omits the content), or under the requested path itself with the symlink's own blob sha; the Worker therefore also computes the Git blob SHA-1 of the returned bytes and omits the content when it does not match the response sha, instead of presenting the target's content as the requested path's content. Content that is not valid UTF-8 is omitted with a reason instead of being decoded with replacement characters, and a leading BOM is preserved.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      path: { type: "string", description: "repository-relative path" },
      ref: { type: "string", description: "branch, tag, or commit OID to read at (optional; defaults to the default branch)" },
    },
    required: ["repo", "path"],
  },
}, {
  name: "github_get_branch",
  description: "Read a branch's current head commit OID in a GitHub repository, as this agent's GitHub App bot. Read-only (GET only, no audit log). repo must be in the GitHub App installation. Use it to obtain the expected_oid / expected_base_oid values that the branch tools require as preconditions.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      branch: { type: "string", description: "branch name (unqualified)" },
    },
    required: ["repo", "branch"],
  },
}, {
  name: "github_list_workflow_runs",
  description: "List recent GitHub Actions workflow runs in a repository, as this agent's GitHub App bot: each run's id, workflow name, status, conclusion, head branch and SHA, event, and timestamps, newest first. Read-only (GET only, no audit log). repo must be in the GitHub App installation. Reading runs uses the Actions permission on the GitHub App (read-only is enough); if the App's permissions are insufficient, calls fail with a permission error. Optional filters: branch (exact branch name) and status (a run status or conclusion such as completed, in_progress, success or failure). limit (1..100, default 30) caps how many of the most recent runs are returned; the result reports total_count and sets truncated: true when older runs were omitted.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      branch: { type: "string", description: "only runs for this branch (optional)" },
      status: { type: "string", description: "only runs with this status or conclusion, e.g. completed, in_progress, success, failure (optional)" },
      limit: { type: "integer", description: "maximum number of recent runs to return (1..100, default 30)" },
    },
    required: ["repo"],
  },
}, {
  name: "github_get_workflow_run",
  description: "Read one GitHub Actions workflow run and its jobs, as this agent's GitHub App bot: the run's status, conclusion, head branch and SHA, event, and timestamps, plus each job's id, name, status, conclusion, timestamps, and its steps (number, name, status, conclusion). Read-only (GET only, no audit log). repo must be in the GitHub App installation. Reading runs uses the Actions permission on the GitHub App (read-only is enough); if the App's permissions are insufficient, calls fail with a permission error. At most 100 jobs are returned: if the run has more, the result reports jobs_total_count and sets jobs_truncated: true instead of silently omitting the rest. Use github_get_workflow_job_log with a job id from this result to read a job's log.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      run_id: { type: "integer", description: "workflow run id" },
    },
    required: ["repo", "run_id"],
  },
}, {
  name: "github_get_workflow_job_log",
  description: "Read the log text of one GitHub Actions workflow job, as this agent's GitHub App bot. Read-only (GET only, including following the log download redirect; no audit log). repo must be in the GitHub App installation. Reading logs uses the Actions permission on the GitHub App (read-only is enough); if the App's permissions are insufficient, calls fail with a permission error. The GitHub API answers with a redirect to a signed download URL: the Worker follows it manually and never sends the App credential to the download host. The log is capped at 262144 bytes (256 KiB): a longer log returns its tail (the end of the log, where CI failures usually appear), cut at a line boundary, with total_bytes and log_truncated: true reporting the omission. The log body is read as a stream and only the returned tail window is kept in memory, so a large log does not exhaust the Worker's memory. A log that looks binary (contains a NUL byte) or is not valid UTF-8 is reported with a reason and no content; both checks cover the whole log, including bytes before the returned tail. Log text can contain sensitive content: GitHub masks registered secrets, but credentials or internal details that a workflow printed can still remain in the log, so do not paste returned log text verbatim into public places.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name" },
      job_id: { type: "integer", description: "workflow job id" },
    },
    required: ["repo", "job_id"],
  },
}, {
  name: "github_get_capabilities",
  description: "Report what this Worker supports: the agent name, the repositories in the GitHub App installation, and the names of the tools it exposes. Read-only: takes no arguments, queries the installation, and writes nothing (no audit log). Use it before choosing a route to check that the target repository and operation are supported by this Worker.",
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
      serverInfo: { name: "github-poster-mcp", version: "0.2.14" },
    });
  }
  if (msg.method === "ping") return jsonRpcResult(msg.id, {});
  if (msg.method && msg.method.startsWith("notifications/")) return null;
  if (msg.method === "tools/list") return jsonRpcResult(msg.id, { tools: TOOLS });
  if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params || {};
    env = { ...env, auditFailures: [] };
    try {
      let out;
      if (name === "github_post_comment") out = await toolPostComment(env, args, props);
      else if (name === "github_create_issue") out = await toolCreateIssue(env, args, props);
      else if (name === "github_create_pull_request") out = await toolCreatePullRequest(env, args, props);
      else if (name === "github_create_commit") out = await toolCreateCommit(env, args, props);
      else if (name === "github_create_branch") out = await toolCreateBranch(env, args, props);
      else if (name === "github_update_issue_body") out = await toolUpdateIssueBody(env, args, props);
      else if (name === "github_update_pull_request_body") out = await toolUpdatePullRequestBody(env, args, props);
      else if (name === "github_set_pull_request_draft") out = await toolSetPullRequestDraft(env, args, props);
      else if (name === "github_close_issue") out = await toolCloseIssue(env, args, props);
      else if (name === "github_update_comment") out = await toolUpdateComment(env, args, props);
      else if (name === "github_close_pull_request") out = await toolClosePullRequest(env, args, props);
      else if (name === "github_delete_branch") out = await toolDeleteBranch(env, args, props);
      else if (name === "github_add_labels") out = await toolAddLabels(env, args, props);
      else if (name === "github_remove_label") out = await toolRemoveLabel(env, args, props);
      else if (name === "github_create_label") out = await toolCreateLabel(env, args, props);
      else if (name === "github_change_pull_request_base") out = await toolChangePullRequestBase(env, args, props);
      else if (name === "github_merge_branch") out = await toolMergeBranch(env, args, props);
      else if (name === "github_force_update_branch") out = await toolForceUpdateBranch(env, args, props);
      else if (name === "github_get_issue") out = await toolGetIssue(env, args, props);
      else if (name === "github_get_pull_request") out = await toolGetPullRequest(env, args, props);
      else if (name === "github_minimize_comments" || name === "github_unminimize_comments") out = await toolMinimizeComments(env, args, props, name === "github_minimize_comments");
      else if (name === "github_list_issue_comments") out = await toolListIssueComments(env, args, props);
      else if (name === "github_get_pull_request_checks") out = await toolGetPullRequestChecks(env, args, props);
      else if (name === "github_get_file_contents") out = await toolGetFileContents(env, args, props);
      else if (name === "github_get_branch") out = await toolGetBranch(env, args, props);
      else if (name === "github_list_workflow_runs") out = await toolListWorkflowRuns(env, args, props);
      else if (name === "github_get_workflow_run") out = await toolGetWorkflowRun(env, args, props);
      else if (name === "github_get_workflow_job_log") out = await toolGetWorkflowJobLog(env, args, props);
      else if (name === "github_get_capabilities") out = await toolGetCapabilities(env);
      else throw new Error(`unknown tool: ${name}`);
      const content = [{ type: "text", text: JSON.stringify(out) }];
      if (env.auditFailures.length) {
        if (name === "github_minimize_comments" || name === "github_unminimize_comments") {
          content.push({ type: "text", text: "The audit record could not be saved to KV. Use the per-item results; check GitHub before retrying." });
        } else content.push({ type: "text", text: `The operation succeeded; do not retry it. Its audit record could not be saved to KV (${env.auditFailures.join(", ")}). Tell the owner to copy it from Workers Logs within 7 days.` });
      }
      return jsonRpcResult(msg.id, { content });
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
<h1>Allow ${escapeHtml(details.clientName)} to act on GitHub as the dot agent?</h1>
${origin}
<p>With this authorization, the app can, only in repositories selected for this GitHub App installation and under the dot agent identity: post comments on issues and pull requests, create issues and draft pull requests (never ready-to-review at creation), create commits on existing non-default branches with a matching expected head, create new non-default branches, edit comments it posted itself, update issue and pull request titles and bodies, mark pull requests ready for review or convert them back to drafts, close issues, close pull requests without merging them, delete branches (only after confirming the branch's current head), add and remove labels on issues and pull requests, create repository labels (an existing label is never overwritten), change the base branch of pull requests (only when the current base matches the expected base given by the caller), merge one branch into another branch (never into the repository's default branch, and only when the target branch's current head matches the expected head OID given by the caller), and force-update a branch's head to a commit that already exists in the repository (never the repository's default branch, and only when the branch's current head matches the expected head OID given by the caller; this rewrites the branch's history and the previous head may become unreachable). The app can also minimize and unminimize explicitly identified eligible PR conversation bot comments (RESOLVED only for changes; never user comments). Existing access tokens may expose these tools; no OAuth scope or GitHub App permission is widened. The app can also read, in those repositories only: issues, pull requests, their comments, check results for a pull request's head commit, file contents, branch heads, GitHub Actions workflow runs and their jobs, and workflow job logs. Reading is read-only — it changes nothing on GitHub — and adding these read operations does not widen what the app can write.</p>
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

// ライブラリは resourceMetadata を 1 つのオリジンに固定するため、オリジンごとに
// プロバイダーを分ける。KV は共有するが、トークンと grant は発行元のオリジンでだけ有効。
function createProvider(origin) {
  return new OAuthProvider({
    apiRoute: "/mcp",
    apiHandler: McpApiHandler,
    defaultHandler: DefaultHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: [POST_SCOPE, "offline_access"],
    requiredScopes: [POST_SCOPE],
    resourceMetadata: {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
    },
  });
}

const defaultProvider = createProvider(WORKERS_DEV_ORIGIN);
const providersByHost = new Map([
  [new URL(WORKERS_DEV_ORIGIN).hostname, defaultProvider],
  [new URL(CUSTOM_DOMAIN_ORIGIN).hostname, createProvider(CUSTOM_DOMAIN_ORIGIN)],
]);

export default {
  fetch(req, env, ctx) {
    // プレビュー URL など未登録のホストは、これまでどおり workers.dev 用で扱う。
    const provider = providersByHost.get(new URL(req.url).hostname) || defaultProvider;
    // ライブラリは env.OAUTH_PROVIDER が未設定のときだけ自身のヘルパーを書き込む。
    // env は同じ isolate のリクエスト間で共有され得るので、別ホストのヘルパーが
    // 残らないよう、リクエストごとに複製して渡す。
    return provider.fetch(req, { ...env }, ctx);
  },
};
