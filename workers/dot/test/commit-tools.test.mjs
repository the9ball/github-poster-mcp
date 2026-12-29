import { generateKeyPairSync } from "node:crypto";
import assert from "node:assert";

// src/index.js からツール実装を取り出す (export していないため該当範囲を評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("// ---- GitHub OAuth (上流 IdP) ----");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ McpApiHandler, commitMessageParts, requireCommitDeclaration, requireFileChanges });";
const { McpApiHandler, commitMessageParts, requireCommitDeclaration, requireFileChanges } =
  eval(code);
const audit = [];
async function mcpCall(env, args, name) {
  audit.length = 0;
  const result = await McpApiHandler.fetch(new Request("https://example.invalid/mcp", {
    method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), env, { props: { login: "test-owner" } });
  assert.equal(result.status, 200);
  const rpc = await result.json();
  if (rpc.result.isError) {
    assert.equal(audit.length, 0, "failure does not produce success audit");
    throw new Error(rpc.result.content[0].text);
  }
  assert.equal(audit.length, 1);
  assert.equal(audit[0].oauth_login, "test-owner");
  assert.equal(audit[0].agent, "dot");
  assert.equal(audit[0].tool, name);
  assert.equal(audit[0].task_id, args.task_id);
  assert.ok(!("body" in audit[0]) && !("fileChanges" in audit[0]));
  if (name === "github_create_commit") {
    assert.deepEqual(audit[0].involved_ais, args.involved_ais);
    assert.equal(audit[0].implemented_by, args.implemented_by);
    assert.equal(audit[0].expected_head_oid, args.expected_head_oid);
  }
  return JSON.parse(rpc.result.content[0].text);
}
const toolCreateCommit = (env, args) => mcpCall(env, args, "github_create_commit");
const toolCreateBranch = (env, args) => mcpCall(env, args, "github_create_branch");

// ---- テスト用 env と fetch スタブ ----
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  GITHUB_APP_ID: "1234",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
  GITHUB_INSTALLATION_ID: "12345",
  AGENT_NAME: "dot",
  AUDIT: { put: async (_key, value) => audit.push(JSON.parse(value)) },
};

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const NEW_OID = "89abcdef0123456789abcdef0123456789abcdef";
const calls = [];
function jsonResponse(status, obj) {
  return { ok: status >= 200 && status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}
const defaultFetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  calls.push({ url, opts });
  const method = opts.method || "GET";
  if (url.includes("/access_tokens")) {
    return jsonResponse(201, { token: "test-token", expires_at: new Date(Date.now() + 3600e3).toISOString() });
  }
  if (url === "https://api.github.com/app" && method === "GET") {
    return jsonResponse(200, { slug: "example-author-agent" });
  }
  if (url === "https://api.github.com/users/example-author-agent%5Bbot%5D" && method === "GET") {
    return jsonResponse(200, { id: 111111, login: "example-author-agent[bot]" });
  }
  if (url === "https://api.github.com/graphql" && method === "POST") {
    return jsonResponse(200, { data: { createCommitOnBranch: { commit: { oid: NEW_OID, url: `https://github.com/the9ball/.dotfiles/commit/${NEW_OID}` }, ref: { name: "feat-x" } } } });
  }
  if (url.endsWith("/repos/the9ball/.dotfiles") && method === "GET") {
    return jsonResponse(200, { default_branch: "main" });
  }
  if (url.includes("/git/ref/heads/") && method === "GET") {
    if (url.endsWith("/git/ref/heads/main")) return jsonResponse(200, { ref: "refs/heads/main", object: { sha: HEAD } });
    if (url.endsWith("/git/ref/heads/exists")) return jsonResponse(200, { ref: "refs/heads/exists", object: { sha: HEAD } });
    if (url.endsWith("/git/ref/heads/feature%23reviewed")) return jsonResponse(200, { ref: "refs/heads/feature#reviewed", object: { sha: HEAD } });
    if (url.endsWith("/git/ref/heads/pct%25name")) return jsonResponse(200, { ref: "refs/heads/pct%name", object: { sha: HEAD } });
    return jsonResponse(404, { message: "Not Found" });
  }
  if (url.endsWith("/git/refs") && method === "POST") {
    const payload = JSON.parse(opts.body);
    return jsonResponse(201, { ref: payload.ref, object: { sha: payload.sha } });
  }
  throw new Error(`unexpected fetch: ${method} ${url}`);
};
globalThis.fetch = defaultFetch;

const BOT = "example-author-agent[bot] <111111+example-author-agent[bot]@users.noreply.github.com>";
const BOT_IDENTITY = { name: "example-author-agent[bot]", email: "111111+example-author-agent[bot]@users.noreply.github.com" };
const OTHER_BOT = "example-other-agent[bot] <222222+example-other-agent[bot]@users.noreply.github.com>";
const DECL = {
  task_id: "TASK-1",
  implemented_by: "Muse <111+Muse@users.noreply.github.com>",
  involved_ais: ["Muse <111+Muse@users.noreply.github.com>", "ChatGPT Dot <222+dot@users.noreply.github.com>", BOT],
};
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const COMMIT_ARGS = {
  repo: "the9ball/.dotfiles",
  branch: "feat-x",
  message_headline: "add a file",
  expected_head_oid: HEAD,
  additions: [{ path: "docs/a.md", contents: b64("# hi\n") }],
  ...DECL,
};
const graphqlCalls = () => calls.filter((c) => c.url === "https://api.github.com/graphql");

// ---- Co-Authored-By の生成: author の bot 本人だけを除き、申告から生成する ----
{
  const parts = commitMessageParts("headline", "body text", DECL, BOT_IDENTITY);
  assert.equal(parts.headline, "headline");
  assert.equal(parts.body, [
    "body text",
    "",
    "Co-Authored-By: Muse <111+Muse@users.noreply.github.com>",
    "Co-Authored-By: ChatGPT Dot <222+dot@users.noreply.github.com>",
  ].join("\n"));
  assert.ok(!parts.body.includes("example-author-agent"), "bot itself is not a co-author");
  const noBody = commitMessageParts("headline", undefined, DECL, BOT_IDENTITY);
  assert.ok(noBody.body.startsWith("Co-Authored-By: Muse"), "trailers become the body when no body given");
  console.log("co-author generation PASS");
}

// ---- Co-Authored-By の除外は bot の正確な同一性だけに限る ----
{
  // 他の bot の関与は落とさない
  const withOtherBot = commitMessageParts("h", "", { ...DECL, involved_ais: [...DECL.involved_ais, OTHER_BOT] }, BOT_IDENTITY);
  assert.ok(withOtherBot.body.includes(`Co-Authored-By: ${OTHER_BOT}`), "another bot stays in the trailers");
  assert.ok(!withOtherBot.body.includes("example-author-agent"), "only the author bot is excluded");
  // 名前だけ・メールアドレスだけが一致する要素は同一性が違うので落とさない
  const sameName = "example-author-agent[bot] <999+someone-else@users.noreply.github.com>";
  const sameEmail = "Some Other Bot <111111+example-author-agent[bot]@users.noreply.github.com>";
  const nearMiss = commitMessageParts("h", "", { ...DECL, involved_ais: [DECL.involved_ais[0], sameName, sameEmail] }, BOT_IDENTITY);
  assert.ok(nearMiss.body.includes(`Co-Authored-By: ${sameName}`), "same name, different email stays");
  assert.ok(nearMiss.body.includes(`Co-Authored-By: ${sameEmail}`), "same email, different name stays");
  // 要素の前後の空白は trim してからトレーラーにする (除外判定も trim 後)
  const padded = commitMessageParts("h", "", { ...DECL, involved_ais: [`  ${DECL.involved_ais[0]}  `, ` ${BOT} `] }, BOT_IDENTITY);
  assert.ok(padded.body.includes("Co-Authored-By: Muse <111+Muse@users.noreply.github.com>"), "entries are trimmed");
  assert.ok(!padded.body.includes("example-author-agent"), "padded author bot entry is still excluded");
  console.log("co-author exact-identity exclusion PASS");
}

// ---- コミット用申告: 'Name <email>' 形式の必須化 ----
assert.throws(() => requireCommitDeclaration({ task_id: "T", implemented_by: "Muse", involved_ais: ["Muse"] }), /'Name <email>' form/);
assert.throws(() => requireCommitDeclaration({ task_id: "T", implemented_by: "Muse <a@b.c>", involved_ais: ["Muse <a@b.c>", "Other"] }), /'Name <email>' form/);
assert.throws(() => requireCommitDeclaration({ task_id: " ", implemented_by: "Muse <a@b.c>", involved_ais: ["Muse <a@b.c>"] }), /task_id/);
assert.throws(() => requireCommitDeclaration({ task_id: "T", implemented_by: "Muse <a@b.c>", involved_ais: ["Dot <d@e.f>"] }), /implemented_by must be included in involved_ais/);
assert.deepEqual(requireCommitDeclaration(DECL), DECL);
console.log("commit declaration PASS");

// ---- ファイル変更のバリデーション ----
assert.throws(() => requireFileChanges({}), /must not both be empty/);
assert.throws(() => requireFileChanges({ additions: [], deletions: [] }), /must not both be empty/);
assert.throws(() => requireFileChanges({ additions: [{ path: "a.txt", contents: b64("x") }, { path: "a.txt", contents: b64("y") }] }), /duplicate path/);
assert.throws(() => requireFileChanges({ additions: [{ path: "a.txt", contents: b64("x") }], deletions: ["a.txt"] }), /duplicate path/);
assert.throws(() => requireFileChanges({ additions: [{ path: "run.sh", contents: b64("x"), mode: "100755" }] }), /only regular files/);
assert.throws(() => requireFileChanges({ additions: [{ path: "/abs.txt", contents: b64("x") }] }), /repository-relative path/);
assert.throws(() => requireFileChanges({ additions: [{ path: "../up.txt", contents: b64("x") }] }), /repository-relative path/);
assert.throws(() => requireFileChanges({ additions: [{ path: "a.txt", contents: "not base64!" }] }), /base64/);
// 1 ファイルあたりの上限 (デコード後 1 MiB) を超える内容は拒否する
assert.throws(() => requireFileChanges({ additions: [{ path: "big.bin", contents: Buffer.alloc(1024 * 1024 + 1).toString("base64") }] }), /per-file limit/);
assert.equal(requireFileChanges({ additions: [{ path: "ok.bin", contents: Buffer.alloc(1024 * 1024).toString("base64") }] }).additions.length, 1);
assert.deepEqual(requireFileChanges({ additions: [{ path: "a.txt", contents: b64("x"), mode: "100644" }] }),
  { additions: [{ path: "a.txt", contents: b64("x") }], deletions: [] });
assert.deepEqual(requireFileChanges({ deletions: ["old.txt"] }), { additions: [], deletions: [{ path: "old.txt" }] });
// 合計上限の境界: 1 MiB を 8 ファイルで共有し、追加 1 byte のときだけ拒否。
const maxFile = Buffer.alloc(1024 * 1024).toString("base64");
const exactTotal = Array.from({ length: 8 }, (_, i) => ({ path: `boundary-${i}.bin`, contents: maxFile }));
const exceedsTotal = [...exactTotal, { path: "extra.bin", contents: b64("x") }];
assert.equal(requireFileChanges({ additions: exactTotal }).additions.length, 8);
assert.throws(() => requireFileChanges({ additions: exceedsTotal }), /total limit of 8388608 bytes/);
console.log("file changes validation PASS");

// ---- コミット作成: 正常系の payload (GraphQL 変数) ----
calls.length = 0;
const commit = await toolCreateCommit(env, { ...COMMIT_ARGS, message_body: "details here" });
assert.equal(commit.oid, NEW_OID);
assert.equal(commit.branch, "feat-x");
assert.equal(graphqlCalls().length, 1, "one GraphQL call");
const variables = JSON.parse(graphqlCalls()[0].opts.body).variables;
// CreateCommitOnBranchInput の公式スキーマ: repositoryNameWithOwner は
// branch (CommittableBranch) の中に入り、input 直下には置かない。
assert.deepEqual(variables.input.branch, { repositoryNameWithOwner: "the9ball/.dotfiles", branchName: "feat-x" });
assert.equal(variables.input.repositoryNameWithOwner, undefined);
assert.equal(variables.input.expectedHeadOid, HEAD);
assert.equal(variables.input.message.headline, "add a file");
assert.equal(variables.input.message.body, [
  "details here",
  "",
  "Co-Authored-By: Muse <111+Muse@users.noreply.github.com>",
  "Co-Authored-By: ChatGPT Dot <222+dot@users.noreply.github.com>",
].join("\n"));
assert.deepEqual(variables.input.fileChanges, { additions: [{ path: "docs/a.md", contents: b64("# hi\n") }], deletions: [] });
assert.equal(graphqlCalls()[0].opts.headers.Authorization, "Bearer test-token");
// bot 同一性取得の認証契約: GET /app は App JWT で、GET /users は
// インストールトークンで取得する (GET /users は App JWT を契約対象外と
// しているため、JWT を使い回していないことをモックで検証する)。
{
  const appCall = calls.find((c) => c.url === "https://api.github.com/app" && (c.opts.method || "GET") === "GET");
  const userCall = calls.find((c) => c.url.includes("/users/") && (c.opts.method || "GET") === "GET");
  assert.ok(appCall, "GET /app was called");
  assert.ok(userCall, "GET /users was called");
  const appAuth = appCall.opts.headers.Authorization;
  assert.ok(appAuth.startsWith("Bearer ") && appAuth.slice("Bearer ".length).split(".").length === 3 && appAuth !== "Bearer test-token",
    "GET /app uses the App JWT");
  assert.equal(userCall.opts.headers.Authorization, "Bearer test-token",
    "GET /users uses the installation token, not the App JWT");
}
calls.length = 0;
await toolCreateCommit(env, { ...COMMIT_ARGS, expected_head_oid: HEAD.toUpperCase() });
assert.equal(JSON.parse(graphqlCalls()[0].opts.body).variables.input.expectedHeadOid, HEAD);
console.log("create commit PASS");

// ---- コミット作成: 拒否系 (GraphQL へは投げない) ----
calls.length = 0;
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, repo: "the9ball/sandbox" }), /installation/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, expected_head_oid: undefined }), /expected_head_oid/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, expected_head_oid: "abc123" }), /expected_head_oid/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, expected_head_oid: "z".repeat(40) }), /expected_head_oid/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, branch: "main" }), /default branch/);
// 完全修飾名の別表記でデフォルトブランチ照合を抜けることはできない
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, branch: "refs/heads/main" }), /unqualified branch name/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, branch: "refs/heads/feat-x" }), /unqualified branch name/);
// ".." セグメントを含む名前も、URL の正規化で階層を抜けられるため拒否する
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, branch: "a/../b" }), /unqualified branch name/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, branch: "../main" }), /unqualified branch name/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, message_body: "x\n\nCo-Authored-By: Someone <s@o.me>" }), /must not contain Co-Authored-By/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, message_headline: "co-authored-by: Someone <s@o.me>" }), /must not contain Co-Authored-By/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, implemented_by: "Muse", involved_ais: ["Muse"] }), /'Name <email>' form/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, additions: [{ path: "run.sh", contents: b64("x"), mode: "100755" }] }), /only regular files/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, additions: [], deletions: [] }), /must not both be empty/);
assert.equal(graphqlCalls().length, 0, "no GraphQL call on rejection");
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, additions: exceedsTotal }), /total limit of 8388608 bytes/);
assert.equal(graphqlCalls().length, 0, "no GraphQL mutation when total cap exceeded");
console.log("create commit rejection PASS");

// ---- コミット作成: 結果不明な失敗の文言 ----
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  if (url === "https://api.github.com/graphql") throw new Error("network error");
  return defaultFetch(url, opts);
};
await assert.rejects(() => toolCreateCommit(env, COMMIT_ARGS), /may already have been applied, so check before retrying/);
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  if (url === "https://api.github.com/graphql") return jsonResponse(502, { message: "Bad Gateway" });
  return defaultFetch(url, opts);
};
await assert.rejects(() => toolCreateCommit(env, COMMIT_ARGS), /check before retrying/);
// GraphQL の errors は確定した拒否なので、結果不明の文言は付けない
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  if (url === "https://api.github.com/graphql") return jsonResponse(200, { errors: [{ message: "Branch has moved" }] });
  return defaultFetch(url, opts);
};
await assert.rejects(() => toolCreateCommit(env, COMMIT_ARGS),
  (e) => { assert.ok(e.message.includes("Branch has moved")); assert.ok(!e.message.includes("check before retrying")); return true; });
// data が null で errors がある場合は、作成されたかどうか判断できない (結果不明)
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  if (url === "https://api.github.com/graphql") return jsonResponse(200, { data: null, errors: [{ message: "Something went wrong" }] });
  return defaultFetch(url, opts);
};
await assert.rejects(() => toolCreateCommit(env, COMMIT_ARGS), /outcome is unknown.*check before retrying/);
// data の各フィールドがすべて null で errors がある応答でも、コードを
// 持たない一般的な実行時エラー (timed out 等) では副作用が無かったことを
// 証明できない。理由 (errors) は残したうえで結果不明として扱い、再試行
// 前確認の文言を維持する
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  if (url === "https://api.github.com/graphql") return jsonResponse(200, { data: { createCommitOnBranch: null }, errors: [{ message: "timed out" }] });
  return defaultFetch(url, opts);
};
await assert.rejects(() => toolCreateCommit(env, COMMIT_ARGS),
  (e) => { assert.ok(e.message.includes("timed out"), "the GraphQL error reason is preserved"); assert.ok(e.message.includes("check before retrying"), "a generic execution error keeps the unknown-outcome caution"); return true; });
// 型付きの実行時エラー (INTERNAL 等) も同様に結果不明として扱う
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  if (url === "https://api.github.com/graphql") return jsonResponse(200, { data: { createCommitOnBranch: null }, errors: [{ message: "Internal error", type: "INTERNAL" }] });
  return defaultFetch(url, opts);
};
await assert.rejects(() => toolCreateCommit(env, COMMIT_ARGS),
  (e) => { assert.ok(e.message.includes("Internal error"), "the GraphQL error reason is preserved"); assert.ok(e.message.includes("check before retrying")); return true; });
// STALE_DATA と他のエラーが混ざる場合は証明できないため結果不明に倒す
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  if (url === "https://api.github.com/graphql") {
    return jsonResponse(200, {
      data: { createCommitOnBranch: null },
      errors: [
        { message: "The current head of the branch is not the expected head", type: "STALE_DATA", extensions: { code: "STALE_DATA" } },
        { message: "timed out" },
      ],
    });
  }
  return defaultFetch(url, opts);
};
await assert.rejects(() => toolCreateCommit(env, COMMIT_ARGS),
  (e) => { assert.ok(e.message.includes("check before retrying"), "a mixed error set is not provably a definite rejection"); return true; });
// STALE_DATA のみで構成される応答は、expectedHeadOid 前提条件で拒否
// された確定した失敗として扱う。理由がエラーに残り、結果不明の文言は
// 付けない
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  if (url === "https://api.github.com/graphql") {
    return jsonResponse(200, {
      data: { createCommitOnBranch: null },
      errors: [{ message: "The current head of the branch is not the expected head", type: "STALE_DATA", extensions: { code: "STALE_DATA" } }],
    });
  }
  return defaultFetch(url, opts);
};
await assert.rejects(() => toolCreateCommit(env, COMMIT_ARGS),
  (e) => { assert.ok(e.message.includes("not the expected head"), "the STALE_DATA reason is preserved"); assert.ok(!e.message.includes("check before retrying")); return true; });
// data の欠落した応答も結果不明
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  if (url === "https://api.github.com/graphql") return jsonResponse(200, {});
  return defaultFetch(url, opts);
};
await assert.rejects(() => toolCreateCommit(env, COMMIT_ARGS), /outcome is unknown.*check before retrying/);
// commit が返っていても、OID の形式が不正なら成功扱いにせず結果不明とする
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  if (url === "https://api.github.com/graphql") {
    return jsonResponse(200, { data: { createCommitOnBranch: { commit: { oid: "not-a-valid-oid", url: "https://example.invalid" }, ref: { name: "feat-x" } } } });
  }
  return defaultFetch(url, opts);
};
await assert.rejects(() => toolCreateCommit(env, COMMIT_ARGS), /outcome is unknown.*check before retrying/);
// OID があっても返された ref / URL が別のものなら結果不明。
for (const [name, url] of [
  ["other-branch", `https://github.com/the9ball/.dotfiles/commit/${NEW_OID}`],
  ["feat-x", `https://github.com/example/other/commit/${NEW_OID}`],
]) {
  globalThis.fetch = async (url2, opts = {}) => {
    if (url2 === "https://api.github.com/graphql") {
      return jsonResponse(200, { data: { createCommitOnBranch: { commit: { oid: NEW_OID, url }, ref: { name } } } });
    }
    return defaultFetch(url2, opts);
  };
  await assert.rejects(() => toolCreateCommit(env, COMMIT_ARGS), /outcome is unknown.*check before retrying/);
}
// data と errors が同時でも、commit が返っていれば作成は成立している
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  if (url === "https://api.github.com/graphql") {
    return jsonResponse(200, {
      data: { createCommitOnBranch: { commit: { oid: NEW_OID, url: `https://github.com/the9ball/.dotfiles/commit/${NEW_OID}` }, ref: { name: "feat-x" } } },
      errors: [{ message: "partial warning" }],
    });
  }
  return defaultFetch(url, opts);
};
{
  const c = await toolCreateCommit(env, COMMIT_ARGS);
  assert.equal(c.oid, NEW_OID);
}
globalThis.fetch = defaultFetch;
console.log("commit unknown outcome PASS");

// ---- ブランチ作成: 正常系 (ブランチ名から / OID から) ----
calls.length = 0;
const br1 = await toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "new-branch", from_ref: "main", task_id: "TASK-1" });
assert.equal(br1.branch, "new-branch");
assert.equal(br1.sha, HEAD);
const refPost = calls.find((c) => c.url.endsWith("/git/refs"));
assert.deepEqual(JSON.parse(refPost.opts.body), { ref: "refs/heads/new-branch", sha: HEAD });
const br2 = await toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "oid-branch", from_ref: HEAD, task_id: "TASK-1" });
assert.equal(br2.sha, HEAD);
// 有効なドットとスラッシュを含むブランチ名を使う。
const brDots = await toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "a.b/c", from_ref: HEAD, task_id: "TASK-1" });
assert.equal(brDots.branch, "a.b/c");
calls.length = 0;
const upper = await toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "upper-oid", from_ref: HEAD.toUpperCase(), task_id: "TASK-1" });
assert.equal(upper.sha, HEAD);
assert.equal(JSON.parse(calls.find(c => c.url.endsWith("/git/refs")).opts.body).sha, HEAD);
globalThis.fetch = async (url, opts = {}) => {
  if (url.endsWith("/git/ref/heads/upper-source")) {
    return jsonResponse(200, { ref: "refs/heads/upper-source", object: { sha: HEAD.toUpperCase() } });
  }
  if (url.endsWith("/git/refs") && opts.method === "POST") {
    const payload = JSON.parse(opts.body);
    assert.equal(payload.sha, HEAD);
    return jsonResponse(201, { ref: payload.ref, object: { sha: HEAD.toUpperCase() } });
  }
  return defaultFetch(url, opts);
};
const upperSource = await toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "from-upper", from_ref: "upper-source", task_id: "TASK-1" });
assert.equal(upperSource.sha, HEAD);
globalThis.fetch = defaultFetch;
console.log("create branch PASS");

// ---- ブランチ名の URL エンコード: # や % を含む名前はエンコードして引く ----
calls.length = 0;
const brHash = await toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "from-hash", from_ref: "feature#reviewed", task_id: "TASK-1" });
assert.equal(brHash.sha, HEAD);
assert.ok(calls.some((c) => c.url.endsWith("/git/ref/heads/feature%23reviewed")), "lookup URL is percent-encoded");
assert.ok(!calls.some((c) => c.url.includes("feature#reviewed")), "a raw # never reaches the request URL");
const brPct = await toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "from-pct", from_ref: "pct%name", task_id: "TASK-1" });
assert.equal(brPct.sha, HEAD);
assert.ok(calls.some((c) => c.url.endsWith("/git/ref/heads/pct%25name")), "% is encoded as %25");
console.log("branch name URL encoding PASS");

// ---- ブランチ作成: 拒否系 (refs 作成へは投げない) ----
calls.length = 0;
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/sandbox", branch: "x", from_ref: "main", task_id: "T" }), /installation/);
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "exists", from_ref: "main", task_id: "T" }), /already exists/);
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "main", from_ref: HEAD, task_id: "T" }), /must not be the default branch/);
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "x", from_ref: "no-such-branch", task_id: "T" }), /from_ref branch not found/);
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "x", from_ref: "main" }), /task_id/);
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "bad branch", from_ref: "main", task_id: "T" }), /branch/);
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "refs/heads/main", from_ref: HEAD, task_id: "T" }), /unqualified branch name/);
assert.equal(calls.filter((c) => c.url.endsWith("/git/refs")).length, 0, "no refs POST on rejection");
console.log("create branch rejection PASS");

// ---- ".." 等のセグメントを含む名前は、GitHub へ何も送らず拒否する ----
// (".." はエンコードで変化せず、URL の正規化でタグ参照や許可リスト外の
// リポジトリへ抜けられるため、入力検証で塞ぐ)
calls.length = 0;
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "x", from_ref: "../tags/v1", task_id: "T" }), /unqualified branch name/);
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "x", from_ref: "../../../../../x/y/git/ref/heads/main", task_id: "T" }), /unqualified branch name/);
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "a/../b", from_ref: HEAD, task_id: "T" }), /unqualified branch name/);
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "a//b", from_ref: HEAD, task_id: "T" }), /unqualified branch name/);
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "a/./b", from_ref: HEAD, task_id: "T" }), /unqualified branch name/);
assert.equal(calls.length, 0, "no GitHub request at all on dot-segment rejection");
console.log("branch dot-segment rejection PASS");

// ---- ブランチ作成: 応答が要求と一致しない場合は結果不明 (成功扱いにしない) ----
// 201 でも応答に SHA が無い (201 {}) 場合や、ref / SHA が要求と違う場合は、
// 要求した SHA で補って成功にせず、結果不明として扱う。
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  if ((opts.method || "GET") === "POST" && url.endsWith("/git/refs")) return jsonResponse(201, {});
  return defaultFetch(url, opts);
};
await assert.rejects(
  () => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "unknown-branch", from_ref: HEAD, task_id: "T" }),
  /outcome is unknown.*check before retrying/);
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  if ((opts.method || "GET") === "POST" && url.endsWith("/git/refs")) {
    const payload = JSON.parse(opts.body);
    return jsonResponse(201, { ref: payload.ref, object: { sha: NEW_OID } });
  }
  return defaultFetch(url, opts);
};
await assert.rejects(
  () => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "mismatch-branch", from_ref: HEAD, task_id: "T" }),
  /outcome is unknown.*check before retrying/);
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  if ((opts.method || "GET") === "POST" && url.endsWith("/git/refs")) {
    const payload = JSON.parse(opts.body);
    return jsonResponse(201, { ref: "refs/heads/other-branch", object: { sha: payload.sha } });
  }
  return defaultFetch(url, opts);
};
await assert.rejects(
  () => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "wrong-ref-branch", from_ref: HEAD, task_id: "T" }),
  /outcome is unknown.*check before retrying/);
globalThis.fetch = defaultFetch;
console.log("create branch unknown outcome PASS");

console.log("commit-tools test PASS (all)");
