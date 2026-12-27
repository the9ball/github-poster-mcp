import { generateKeyPairSync, createHash } from "node:crypto";
import assert from "node:assert";

// src/index.js からツール実装を取り出す
// (export していないため handleMcp の直後までを評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("const McpApiHandler");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ toolUpdateComment, toolClosePullRequest, toolDeleteBranch, handleMcp });";
const { toolUpdateComment, toolClosePullRequest, toolDeleteBranch, handleMcp } =
  eval(code);

const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");

// ---- テスト用 env と fetch スタブ (対象の状態を保持する) ----
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  ALLOWED_REPOS: "the9ball/.dotfiles,the9ball/github-poster-mcp",
  GITHUB_APP_ID: "6405974",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
  GITHUB_INSTALLATION_ID: "67890",
  AGENT_NAME: "dot",
};
const props = { login: "the9ball" };
const BOT_LOGIN = "the9ball-dot-agent[bot]";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

const store = {
  comments: {
    5001: { id: 5001, body: "original comment", html_url: "https://github.com/the9ball/.dotfiles/issues/42#issuecomment-5001", user: { login: BOT_LOGIN } },
    5002: { id: 5002, body: "someone else's comment", html_url: "https://github.com/the9ball/.dotfiles/issues/42#issuecomment-5002", user: { login: "the9ball" } },
  },
  pulls: {
    9: { id: 900, number: 9, state: "open", merged_at: null, html_url: "https://github.com/the9ball/.dotfiles/pull/9", user: { login: BOT_LOGIN } },
    10: { id: 901, number: 10, state: "closed", merged_at: null, html_url: "https://github.com/the9ball/.dotfiles/pull/10", user: { login: BOT_LOGIN } },
  },
  branches: { "feature-x": SHA_A, "topic/deep": SHA_C, main: SHA_B },
};

const calls = [];
let commentPatchOverride = null;
let pullPatchOverride = null;
let deleteKeepsRef = false;
function jsonResponse(status, obj) {
  return { ok: status >= 200 && status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}
globalThis.fetch = async (url, opts = {}) => {
  const method = opts.method || "GET";
  calls.push({ url, opts, method });
  if (url.includes("/access_tokens")) {
    return jsonResponse(201, { token: "test-token", expires_at: new Date(Date.now() + 3600e3).toISOString() });
  }
  if (url === "https://api.github.com/app") {
    return jsonResponse(200, { slug: "the9ball-dot-agent" });
  }
  const commentMatch = url.match(/\/repos\/the9ball\/\.dotfiles\/issues\/comments\/(\d+)$/);
  if (commentMatch) {
    const target = store.comments[commentMatch[1]];
    if (!target) return jsonResponse(404, { message: "Not Found" });
    if (method === "GET") return jsonResponse(200, { ...target });
    if (method === "PATCH") {
      if (commentPatchOverride) return commentPatchOverride(JSON.parse(opts.body));
      Object.assign(target, JSON.parse(opts.body));
      return jsonResponse(200, { ...target });
    }
  }
  const pullMatch = url.match(/\/repos\/the9ball\/\.dotfiles\/pulls\/(\d+)$/);
  if (pullMatch) {
    const target = store.pulls[pullMatch[1]];
    if (!target) return jsonResponse(404, { message: "Not Found" });
    if (method === "GET") return jsonResponse(200, { ...target });
    if (method === "PATCH") {
      if (pullPatchOverride) return pullPatchOverride(JSON.parse(opts.body));
      Object.assign(target, JSON.parse(opts.body));
      return jsonResponse(200, { ...target });
    }
  }
  if (url === "https://api.github.com/repos/the9ball/.dotfiles" && method === "GET") {
    return jsonResponse(200, { default_branch: "main" });
  }
  const refMatch = url.match(/\/repos\/the9ball\/\.dotfiles\/git\/ref\/heads\/(.+)$/);
  if (refMatch && method === "GET") {
    const branch = refMatch[1].split("/").map(decodeURIComponent).join("/");
    if (!(branch in store.branches)) return jsonResponse(404, { message: "Not Found" });
    return jsonResponse(200, { ref: `refs/heads/${branch}`, object: { sha: store.branches[branch], type: "commit" } });
  }
  const deleteMatch = url.match(/\/repos\/the9ball\/\.dotfiles\/git\/refs\/heads\/(.+)$/);
  if (deleteMatch && method === "DELETE") {
    const branch = deleteMatch[1].split("/").map(decodeURIComponent).join("/");
    if (!deleteKeepsRef) delete store.branches[branch];
    return { ok: true, status: 204, json: async () => { throw new Error("no body"); }, text: async () => "" };
  }
  throw new Error(`unexpected fetch: ${method} ${url}`);
};
const patchCalls = () => calls.filter((c) => c.method === "PATCH");
const deleteCalls = () => calls.filter((c) => c.method === "DELETE");

// ---- コメント編集: 正常系 (自 bot のコメント) ----
calls.length = 0;
const edited = await toolUpdateComment(env, {
  repo: "the9ball/.dotfiles", comment_id: 5001, body: "edited comment",
  expected_body_sha256: sha256("original comment"),
}, props);
assert.equal(edited.id, 5001);
assert.equal(edited.user, BOT_LOGIN);
assert.equal(edited.body_sha256, sha256("edited comment"));
assert.equal(store.comments[5001].body, "edited comment");
assert.equal(patchCalls().length, 1);
console.log("update comment PASS");

// ---- コメント編集: 他者のコメントは拒否 (PATCH しない) ----
calls.length = 0;
await assert.rejects(
  () => toolUpdateComment(env, {
    repo: "the9ball/.dotfiles", comment_id: 5002, body: "rewrite someone else",
    expected_body_sha256: sha256("someone else's comment"),
  }, props),
  /only comments posted by this agent's own GitHub App bot/
);
assert.equal(patchCalls().length, 0);
assert.equal(store.comments[5002].body, "someone else's comment");
console.log("update comment other author PASS");

// ---- コメント編集: 照合不一致・照合値の欠落・allowlist 外は拒否 ----
await assert.rejects(
  () => toolUpdateComment(env, {
    repo: "the9ball/.dotfiles", comment_id: 5001, body: "x",
    expected_body_sha256: sha256("stale body"),
  }, props),
  /body hash mismatch/
);
await assert.rejects(
  () => toolUpdateComment(env, { repo: "the9ball/.dotfiles", comment_id: 5001, body: "x" }, props),
  /expected_body_sha256/
);
await assert.rejects(
  () => toolUpdateComment(env, {
    repo: "the9ball/sandbox", comment_id: 5001, body: "x",
    expected_body_sha256: sha256("edited comment"),
  }, props),
  /allowlist/
);
assert.equal(patchCalls().length, 0);
console.log("update comment precondition PASS");

// ---- コメント編集: 応答が確認できない場合は結果不明で、監査も書かない ----
const auditPuts = [];
const auditValues = [];
const envAudit = { ...env, AUDIT: { put: async (k, v) => { auditPuts.push(k); auditValues.push(v); } } };
commentPatchOverride = () => jsonResponse(200, {});
await assert.rejects(
  () => toolUpdateComment(envAudit, {
    repo: "the9ball/.dotfiles", comment_id: 5001, body: "v2",
    expected_body_sha256: sha256(store.comments[5001].body),
  }, props),
  /outcome is unknown/
);
assert.equal(auditPuts.length, 0);
commentPatchOverride = null;
// 成功時は監査を 1 件だけ書き、本文は含めず、oauth_login が残る
const editedWithAudit = await toolUpdateComment(envAudit, {
  repo: "the9ball/.dotfiles", comment_id: 5001, body: "AUDIT-PROBE edited text",
  expected_body_sha256: sha256(store.comments[5001].body),
}, props);
assert.equal(editedWithAudit.id, 5001);
assert.equal(auditPuts.length, 1);
assert.ok(!auditValues[0].includes("AUDIT-PROBE"));
const auditEntry = JSON.parse(auditValues[0]);
assert.equal(auditEntry.tool, "github_update_comment");
assert.equal(auditEntry.comment_id, 5001);
assert.equal(auditEntry.oauth_login, "the9ball");
console.log("update comment response verification PASS");

// ---- PR クローズ: 正常系と冪等 ----
calls.length = 0;
const closedPr = await toolClosePullRequest(env, { repo: "the9ball/.dotfiles", number: 9 }, props);
assert.equal(closedPr.changed, true);
assert.equal(closedPr.state, "closed");
assert.equal(closedPr.merged, false);
assert.equal(store.pulls[9].state, "closed");
assert.deepEqual(JSON.parse(patchCalls()[0].opts.body), { state: "closed" });
calls.length = 0;
auditPuts.length = 0;
const closedAgain = await toolClosePullRequest(envAudit, { repo: "the9ball/.dotfiles", number: 10 }, props);
assert.equal(closedAgain.changed, false);
assert.equal(patchCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("close pull request PASS");

// ---- PR クローズ: 応答が確認できない場合は結果不明 ----
store.pulls[9].state = "open";
pullPatchOverride = () => jsonResponse(200, {});
await assert.rejects(
  () => toolClosePullRequest(env, { repo: "the9ball/.dotfiles", number: 9 }, props),
  /outcome is unknown/
);
pullPatchOverride = () => jsonResponse(200, { id: 900, number: 9, state: "open", merged_at: null, html_url: store.pulls[9].html_url, user: { login: BOT_LOGIN } });
await assert.rejects(
  () => toolClosePullRequest(env, { repo: "the9ball/.dotfiles", number: 9 }, props),
  /outcome is unknown/
);
pullPatchOverride = null;
await assert.rejects(
  () => toolClosePullRequest(env, { repo: "the9ball/sandbox", number: 9 }, props),
  /allowlist/
);
console.log("close pull request response verification PASS");

// ---- ブランチ削除: 正常系 ----
calls.length = 0;
const deleted = await toolDeleteBranch(env, {
  repo: "the9ball/.dotfiles", branch: "feature-x", expected_oid: SHA_A,
}, props);
assert.equal(deleted.deleted, true);
assert.equal(deleted.deleted_oid, SHA_A);
assert.ok(!("feature-x" in store.branches));
assert.equal(deleteCalls().length, 1);
const deletedDeep = await toolDeleteBranch(env, {
  repo: "the9ball/.dotfiles", branch: "topic/deep", expected_oid: SHA_C,
}, props);
assert.equal(deletedDeep.deleted, true);
assert.ok(!("topic/deep" in store.branches));
console.log("delete branch PASS");

// ---- ブランチ削除: OID 不一致・デフォルトブランチ・存在しないブランチは拒否 ----
store.branches["feature-y"] = SHA_A;
calls.length = 0;
await assert.rejects(
  () => toolDeleteBranch(env, {
    repo: "the9ball/.dotfiles", branch: "feature-y", expected_oid: SHA_B,
  }, props),
  /branch head mismatch/
);
await assert.rejects(
  () => toolDeleteBranch(env, { repo: "the9ball/.dotfiles", branch: "feature-y", expected_oid: "abc" }, props),
  /expected_oid/
);
await assert.rejects(
  () => toolDeleteBranch(env, {
    repo: "the9ball/.dotfiles", branch: "main", expected_oid: SHA_B,
  }, props),
  /default branch/
);
await assert.rejects(
  () => toolDeleteBranch(env, {
    repo: "the9ball/.dotfiles", branch: "no-such-branch", expected_oid: SHA_A,
  }, props),
  /branch not found/
);
await assert.rejects(
  () => toolDeleteBranch(env, {
    repo: "the9ball/sandbox", branch: "feature-y", expected_oid: SHA_A,
  }, props),
  /allowlist/
);
assert.equal(deleteCalls().length, 0);
assert.equal(store.branches["feature-y"], SHA_A);
assert.equal(store.branches.main, SHA_B);
console.log("delete branch guards PASS");

// ---- ブランチ削除: 削除後に ref が残っていたら結果不明として扱う ----
deleteKeepsRef = true;
await assert.rejects(
  () => toolDeleteBranch(env, {
    repo: "the9ball/.dotfiles", branch: "feature-y", expected_oid: SHA_A,
  }, props),
  /still exists/
);
deleteKeepsRef = false;
console.log("delete branch verification PASS");

// ---- handleMcp の分岐: github_delete_branch が実際に削除へ届く ----
store.branches["routed-branch"] = SHA_B;
const mcpReq = (msg) => ({ json: async () => msg });
const routedDelete = await handleMcp(env, mcpReq({
  jsonrpc: "2.0", id: 1, method: "tools/call",
  params: {
    name: "github_delete_branch",
    arguments: { repo: "the9ball/.dotfiles", branch: "routed-branch", expected_oid: SHA_B },
  },
}), props);
assert.equal(routedDelete.result.isError, undefined);
const routedDeleteOut = JSON.parse(routedDelete.result.content[0].text);
assert.equal(routedDeleteOut.deleted, true);
assert.ok(!("routed-branch" in store.branches));
console.log("handleMcp routes PASS");

console.log("edit-close-delete-tools test PASS (all)");
