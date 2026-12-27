import { generateKeyPairSync } from "node:crypto";
import assert from "node:assert";

// src/index.js からツール実装を取り出す (export していないため該当範囲を評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("const DECLARATION_PROPERTIES");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ toolCreateCommit, toolCreateBranch, commitMessageParts, requireCommitDeclaration, requireFileChanges });";
const { toolCreateCommit, toolCreateBranch, commitMessageParts, requireCommitDeclaration, requireFileChanges } =
  eval(code);

// ---- テスト用 env と fetch スタブ ----
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  ALLOWED_REPOS: "the9ball/.dotfiles,the9ball/github-poster-mcp",
  GITHUB_APP_ID: "6405395",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
  GITHUB_INSTALLATION_ID: "12345",
  AGENT_NAME: "muse",
};

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const NEW_OID = "89abcdef0123456789abcdef0123456789abcdef";
const calls = [];
function jsonResponse(status, obj) {
  return { ok: status >= 200 && status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}
const defaultFetch = async (url, opts = {}) => {
  calls.push({ url, opts });
  const method = opts.method || "GET";
  if (url.includes("/access_tokens")) {
    return jsonResponse(201, { token: "test-token", expires_at: new Date(Date.now() + 3600e3).toISOString() });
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
    return jsonResponse(404, { message: "Not Found" });
  }
  if (url.endsWith("/git/refs") && method === "POST") {
    const payload = JSON.parse(opts.body);
    return jsonResponse(201, { ref: payload.ref, object: { sha: payload.sha } });
  }
  throw new Error(`unexpected fetch: ${method} ${url}`);
};
globalThis.fetch = defaultFetch;

const BOT = "the9ball-muse-agent[bot] <373914496+the9ball-muse-agent[bot]@users.noreply.github.com>";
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

// ---- Co-Authored-By の生成: author の bot は除き、申告から生成する ----
{
  const parts = commitMessageParts("headline", "body text", DECL);
  assert.equal(parts.headline, "headline");
  assert.equal(parts.body, [
    "body text",
    "",
    "Co-Authored-By: Muse <111+Muse@users.noreply.github.com>",
    "Co-Authored-By: ChatGPT Dot <222+dot@users.noreply.github.com>",
  ].join("\n"));
  assert.ok(!parts.body.includes("the9ball-muse-agent"), "bot itself is not a co-author");
  const noBody = commitMessageParts("headline", undefined, DECL);
  assert.ok(noBody.body.startsWith("Co-Authored-By: Muse"), "trailers become the body when no body given");
  console.log("co-author generation PASS");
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
assert.deepEqual(requireFileChanges({ additions: [{ path: "a.txt", contents: b64("x"), mode: "100644" }] }),
  { additions: [{ path: "a.txt", contents: b64("x") }], deletions: [] });
assert.deepEqual(requireFileChanges({ deletions: ["old.txt"] }), { additions: [], deletions: [{ path: "old.txt" }] });
console.log("file changes validation PASS");

// ---- コミット作成: 正常系の payload (GraphQL 変数) ----
calls.length = 0;
const commit = await toolCreateCommit(env, { ...COMMIT_ARGS, message_body: "details here" });
assert.equal(commit.oid, NEW_OID);
assert.equal(commit.branch, "feat-x");
assert.equal(graphqlCalls().length, 1, "one GraphQL call");
const variables = JSON.parse(graphqlCalls()[0].opts.body).variables;
assert.equal(variables.input.repositoryNameWithOwner, "the9ball/.dotfiles");
assert.deepEqual(variables.input.branch, { branchName: "feat-x" });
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
console.log("create commit PASS");

// ---- コミット作成: 拒否系 (GraphQL へは投げない) ----
calls.length = 0;
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, repo: "the9ball/sandbox" }), /allowlist/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, expected_head_oid: undefined }), /expected_head_oid/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, expected_head_oid: "abc123" }), /expected_head_oid/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, expected_head_oid: "z".repeat(40) }), /expected_head_oid/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, branch: "main" }), /default branch/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, message_body: "x\n\nCo-Authored-By: Someone <s@o.me>" }), /must not contain Co-Authored-By/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, message_headline: "co-authored-by: Someone <s@o.me>" }), /must not contain Co-Authored-By/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, implemented_by: "Muse", involved_ais: ["Muse"] }), /'Name <email>' form/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, additions: [{ path: "run.sh", contents: b64("x"), mode: "100755" }] }), /only regular files/);
await assert.rejects(() => toolCreateCommit(env, { ...COMMIT_ARGS, additions: [], deletions: [] }), /must not both be empty/);
assert.equal(graphqlCalls().length, 0, "no GraphQL call on rejection");
console.log("create commit rejection PASS");

// ---- コミット作成: 結果不明な失敗の文言 ----
globalThis.fetch = async (url, opts = {}) => {
  if (url === "https://api.github.com/graphql") throw new Error("network error");
  return defaultFetch(url, opts);
};
await assert.rejects(() => toolCreateCommit(env, COMMIT_ARGS), /may already have been created, so check before retrying/);
globalThis.fetch = async (url, opts = {}) => {
  if (url === "https://api.github.com/graphql") return jsonResponse(502, { message: "Bad Gateway" });
  return defaultFetch(url, opts);
};
await assert.rejects(() => toolCreateCommit(env, COMMIT_ARGS), /check before retrying/);
// GraphQL の errors は確定した拒否なので、結果不明の文言は付けない
globalThis.fetch = async (url, opts = {}) => {
  if (url === "https://api.github.com/graphql") return jsonResponse(200, { errors: [{ message: "Branch has moved" }] });
  return defaultFetch(url, opts);
};
await assert.rejects(() => toolCreateCommit(env, COMMIT_ARGS),
  (e) => { assert.ok(e.message.includes("Branch has moved")); assert.ok(!e.message.includes("check before retrying")); return true; });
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
console.log("create branch PASS");

// ---- ブランチ作成: 拒否系 (refs 作成へは投げない) ----
calls.length = 0;
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/sandbox", branch: "x", from_ref: "main", task_id: "T" }), /allowlist/);
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "exists", from_ref: "main", task_id: "T" }), /already exists/);
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "main", from_ref: HEAD, task_id: "T" }), /must not be the default branch/);
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "x", from_ref: "no-such-branch", task_id: "T" }), /from_ref branch not found/);
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "x", from_ref: "main" }), /task_id/);
await assert.rejects(() => toolCreateBranch(env, { repo: "the9ball/.dotfiles", branch: "bad branch", from_ref: "main", task_id: "T" }), /branch/);
assert.equal(calls.filter((c) => c.url.endsWith("/git/refs")).length, 0, "no refs POST on rejection");
console.log("create branch rejection PASS");

console.log("commit-tools test PASS (all)");
