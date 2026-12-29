import { generateKeyPairSync, createHash } from "node:crypto";
import assert from "node:assert";

// src/index.js からツール実装を取り出す (export していないため該当範囲を評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("const DECLARATION_PROPERTIES");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ toolUpdateComment, toolClosePullRequest, toolDeleteBranch, sha256Hex });";
const { toolUpdateComment, toolClosePullRequest, toolDeleteBranch, sha256Hex } =
  eval(code);

// handleMcp の分岐テスト用に、末尾まで (TOOLS と handleMcp を含む) も取り出す
const mcpCode = src.slice(start).replace("export default {", "const __defaultExport = {") +
  "\n;({ handleMcp });";
const { handleMcp } = eval(mcpCode);

const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");

// ---- テスト用 env と fetch スタブ (対象の状態を保持する) ----
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  GITHUB_APP_ID: "6405395",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
  GITHUB_INSTALLATION_ID: "12345",
  AGENT_NAME: "muse",
};
const BOT_LOGIN = "the9ball-muse-agent[bot]";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

const store = {
  comments: {
    5001: { id: 5001, body: "original comment", html_url: "https://github.com/the9ball/.dotfiles/issues/42#issuecomment-5001", user: { login: BOT_LOGIN } },
    5002: { id: 5002, body: "someone else's comment", html_url: "https://github.com/the9ball/.dotfiles/issues/42#issuecomment-5002", user: { login: "the9ball" } },
    5003: { id: 5003, body: "other bot's comment", html_url: "https://github.com/the9ball/.dotfiles/issues/42#issuecomment-5003", user: { login: "the9ball-dot-agent[bot]" } },
  },
  pulls: {
    9: { id: 900, number: 9, state: "open", merged_at: null, html_url: "https://github.com/the9ball/.dotfiles/pull/9", user: { login: BOT_LOGIN }, head: { ref: "pr-nine-branch" }, base: { ref: "main" } },
    10: { id: 901, number: 10, state: "closed", merged_at: null, html_url: "https://github.com/the9ball/.dotfiles/pull/10", user: { login: BOT_LOGIN }, head: { ref: "pr-ten-branch" }, base: { ref: "main" } },
  },
  branches: { "feature-x": SHA_A, "topic/deep": SHA_C, main: SHA_B },
};

const calls = [];
let commentPatchOverride = null;
let pullPatchOverride = null;
let pullListOverride = null;
let deleteKeepsRef = false;
let moveHeadBeforeMutation = null;
let postDeleteRefBehavior = null;
let mutationApplied = false;
let refNameOverride = null;
function jsonResponse(status, obj) {
  return { ok: status >= 200 && status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}
let forkInfo = { fork: false, forks_count: 0, network_count: 0 };
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    return Response.json({ total_count: 2, repositories: [
      { full_name: "the9ball/.dotfiles" }, { full_name: "the9ball/github-poster-mcp" },
    ] });
  }
  const method = opts.method || "GET";
  calls.push({ url, opts, method });
  if (url.includes("/access_tokens")) {
    return jsonResponse(201, { token: "test-token", expires_at: new Date(Date.now() + 3600e3).toISOString() });
  }
  if (url === "https://api.github.com/app") {
    return jsonResponse(200, { slug: "the9ball-muse-agent" });
  }
  if (url.startsWith("https://api.github.com/users/")) {
    return jsonResponse(200, { id: 373914496, login: BOT_LOGIN });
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
  if (url.startsWith("https://api.github.com/repos/the9ball/.dotfiles/pulls?") && method === "GET") {
    // ブランチ削除の使用状況確認 (open な PR の head / base 照会) への応答。
    // 要求の state を見て絞り込む (GitHub の既定は open)。state を無視して
    // open だけを返すと、実装が state=all 等へ変わっても検出できない。
    if (pullListOverride) return pullListOverride();
    const query = new URL(url).searchParams;
    const head = query.get("head");
    const base = query.get("base");
    const state = query.get("state") || "open";
    const list = Object.values(store.pulls).filter((pr) => {
      if (state !== "all" && pr.state !== state) return false;
      if (head !== null) return head === `the9ball:${pr.head.ref}`;
      if (base !== null) return pr.base.ref === base;
      return true;
    });
    return jsonResponse(200, list);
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
    return jsonResponse(200, { default_branch: "main", ...forkInfo, node_id: "REPO_NODE_ID" });
  }
  if (url === "https://api.github.com/graphql" && method === "POST") {
    const payload = JSON.parse(opts.body);
    if (typeof payload.query === "string" && payload.query.includes("updateRefs")) {
      const input = payload.variables.input;
      const refUpdate = input.refUpdates[0];
      const branch = refUpdate.name.replace(/^refs\/heads\//, "");
      if (moveHeadBeforeMutation) {
        // 照合 (GET) の後、mutation の前に別経路で先端が動いた状況を再現する
        store.branches[branch] = moveHeadBeforeMutation;
        moveHeadBeforeMutation = null;
      }
      if (input.repositoryId !== "REPO_NODE_ID" || store.branches[branch] !== refUpdate.beforeOid) {
        return jsonResponse(200, {
          data: { updateRefs: null },
          errors: [{ type: "STALE_DATA", message: "Invalid beforeOid: the ref has moved" }],
        });
      }
      if (!deleteKeepsRef) delete store.branches[branch];
      mutationApplied = true;
      return jsonResponse(200, { data: { updateRefs: { clientMutationId: null } } });
    }
    throw new Error(`unexpected graphql: ${payload.query}`);
  }
  const refMatch = url.match(/\/repos\/the9ball\/\.dotfiles\/git\/ref\/heads\/(.+)$/);
  if (refMatch && method === "GET") {
    const branch = refMatch[1].split("/").map(decodeURIComponent).join("/");
    if (mutationApplied && postDeleteRefBehavior === "empty200") return jsonResponse(200, {});
    if (mutationApplied && postDeleteRefBehavior === "throw") throw new Error("connection reset");
    if (!(branch in store.branches)) return jsonResponse(404, { message: "Not Found" });
    if (refNameOverride) return jsonResponse(200, { ref: refNameOverride, object: { sha: store.branches[branch], type: "commit" } });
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
const graphqlCalls = () => calls.filter((c) => c.url === "https://api.github.com/graphql");

assert.equal(await sha256Hex("hello"), sha256("hello"));

// ---- コメント編集: 正常系 (自 bot のコメント) ----
calls.length = 0;
const edited = await toolUpdateComment(env, {
  repo: "the9ball/.dotfiles", comment_id: 5001, body: "edited comment",
  expected_body_sha256: sha256("original comment"),
});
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
  }),
  /only comments posted by this agent's own GitHub App bot/
);
assert.equal(patchCalls().length, 0);
assert.equal(store.comments[5002].body, "someone else's comment");
console.log("update comment other author PASS");

// ---- コメント編集: 別の App の bot のコメントも拒否 (投稿者確認は自 bot との完全一致) ----
calls.length = 0;
await assert.rejects(
  () => toolUpdateComment(env, {
    repo: "the9ball/.dotfiles", comment_id: 5003, body: "rewrite other bot",
    expected_body_sha256: sha256("other bot's comment"),
  }),
  /only comments posted by this agent's own GitHub App bot/
);
assert.equal(patchCalls().length, 0);
assert.equal(store.comments[5003].body, "other bot's comment");
console.log("update comment other bot PASS");

// ---- コメント編集: 照合不一致・照合値の欠落は拒否 ----
await assert.rejects(
  () => toolUpdateComment(env, {
    repo: "the9ball/.dotfiles", comment_id: 5001, body: "x",
    expected_body_sha256: sha256("stale body"),
  }),
  /body hash mismatch/
);
await assert.rejects(
  () => toolUpdateComment(env, { repo: "the9ball/.dotfiles", comment_id: 5001, body: "x" }),
  /expected_body_sha256/
);
assert.equal(patchCalls().length, 0);
// installation 外は拒否
await assert.rejects(
  () => toolUpdateComment(env, {
    repo: "the9ball/sandbox", comment_id: 5001, body: "x",
    expected_body_sha256: sha256("edited comment"),
  }),
  /installation/
);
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
  }),
  /outcome is unknown/
);
assert.equal(auditPuts.length, 0);
commentPatchOverride = () => jsonResponse(200, { id: 5001, body: "different body", html_url: store.comments[5001].html_url, user: { login: BOT_LOGIN } });
await assert.rejects(
  () => toolUpdateComment(envAudit, {
    repo: "the9ball/.dotfiles", comment_id: 5001, body: "v2",
    expected_body_sha256: sha256(store.comments[5001].body),
  }),
  /outcome is unknown/
);
assert.equal(auditPuts.length, 0);
// 応答の ID が対象と違う場合も結果不明 (本文が一致していても成功にしない)
commentPatchOverride = (reqBody) => jsonResponse(200, { id: 9999, body: reqBody.body, html_url: store.comments[5001].html_url, user: { login: BOT_LOGIN } });
await assert.rejects(
  () => toolUpdateComment(envAudit, {
    repo: "the9ball/.dotfiles", comment_id: 5001, body: "v2",
    expected_body_sha256: sha256(store.comments[5001].body),
  }),
  /outcome is unknown/
);
assert.equal(auditPuts.length, 0);
commentPatchOverride = null;
// 成功時は監査を 1 件だけ書き、本文は含めない
const editedWithAudit = await toolUpdateComment(envAudit, {
  repo: "the9ball/.dotfiles", comment_id: 5001, body: "AUDIT-PROBE edited text",
  expected_body_sha256: sha256(store.comments[5001].body),
});
assert.equal(editedWithAudit.id, 5001);
assert.equal(auditPuts.length, 1);
assert.ok(!auditValues[0].includes("AUDIT-PROBE"));
const auditEntry = JSON.parse(auditValues[0]);
assert.equal(auditEntry.tool, "github_update_comment");
assert.equal(auditEntry.comment_id, 5001);
console.log("update comment response verification PASS");

// ---- PR クローズ: 正常系 (マージしない) ----
calls.length = 0;
const closedPr = await toolClosePullRequest(env, { repo: "the9ball/.dotfiles", number: 9 });
assert.equal(closedPr.changed, true);
assert.equal(closedPr.state, "closed");
assert.equal(closedPr.merged, false);
assert.equal(store.pulls[9].state, "closed");
assert.deepEqual(JSON.parse(patchCalls()[0].opts.body), { state: "closed" });
console.log("close pull request PASS");

// ---- PR クローズ: 冪等 (既に閉じている場合は何もしない) ----
calls.length = 0;
auditPuts.length = 0;
const closedAgain = await toolClosePullRequest(envAudit, { repo: "the9ball/.dotfiles", number: 10 });
assert.equal(closedAgain.changed, false);
assert.equal(closedAgain.state, "closed");
assert.equal(patchCalls().length, 0);
assert.equal(auditPuts.length, 0);
// いま閉じた PR への再呼び出しも冪等
const closedNineAgain = await toolClosePullRequest(env, { repo: "the9ball/.dotfiles", number: 9 });
assert.equal(closedNineAgain.changed, false);
console.log("close pull request idempotent PASS");

// ---- PR クローズ: 応答が確認できない場合は結果不明 ----
store.pulls[9].state = "open";
pullPatchOverride = () => jsonResponse(200, {});
await assert.rejects(
  () => toolClosePullRequest(env, { repo: "the9ball/.dotfiles", number: 9 }),
  /outcome is unknown/
);
pullPatchOverride = () => jsonResponse(200, { id: 900, number: 9, state: "open", merged_at: null, html_url: store.pulls[9].html_url, user: { login: BOT_LOGIN } });
await assert.rejects(
  () => toolClosePullRequest(env, { repo: "the9ball/.dotfiles", number: 9 }),
  /outcome is unknown/
);
// 応答の番号が対象と違う場合も結果不明 (ID と state が一致していても成功にしない)
pullPatchOverride = () => jsonResponse(200, { id: 900, number: 999, state: "closed", merged_at: null, html_url: store.pulls[9].html_url, user: { login: BOT_LOGIN } });
await assert.rejects(
  () => toolClosePullRequest(env, { repo: "the9ball/.dotfiles", number: 9 }),
  /outcome is unknown/
);
pullPatchOverride = null;
await assert.rejects(
  () => toolClosePullRequest(env, { repo: "the9ball/sandbox", number: 9 }),
  /installation/
);
console.log("close pull request response verification PASS");

const originalInfo = forkInfo;
for (forkInfo of [{}, { ...originalInfo, fork: true }, { ...originalInfo, forks_count: 1 },
                    { ...originalInfo, network_count: 1 }]) {
  await assert.rejects(toolDeleteBranch(env, {
    repo: "the9ball/.dotfiles", branch: "feature-x", expected_oid: SHA_A,
  }), /fork network/);
  assert.ok("feature-x" in store.branches);
}
forkInfo = originalInfo;

// ---- ブランチ削除: 正常系 (GraphQL の条件付き更新で削除する) ----
calls.length = 0;
const deleted = await toolDeleteBranch(env, {
  repo: "the9ball/.dotfiles", branch: "feature-x", expected_oid: SHA_A,
});
assert.equal(deleted.deleted, true);
assert.equal(deleted.deleted_oid, SHA_A);
assert.ok(!("feature-x" in store.branches));
// 無条件の REST DELETE は使わず、beforeOid を固定した updateRefs で消す
assert.equal(deleteCalls().length, 0);
assert.equal(graphqlCalls().length, 1);
const mutationBody = JSON.parse(graphqlCalls()[0].opts.body);
assert.equal(mutationBody.variables.input.repositoryId, "REPO_NODE_ID");
assert.deepEqual(mutationBody.variables.input.refUpdates, [
  { name: "refs/heads/feature-x", afterOid: "0".repeat(40), beforeOid: SHA_A },
]);
// スラッシュを含むブランチ名も削除できる
const deletedDeep = await toolDeleteBranch(env, {
  repo: "the9ball/.dotfiles", branch: "topic/deep", expected_oid: SHA_C,
});
assert.equal(deletedDeep.deleted, true);
assert.ok(!("topic/deep" in store.branches));
console.log("delete branch PASS");

// ---- ブランチ削除: OID 不一致は拒否 (削除を実行しない) ----
store.branches["feature-y"] = SHA_A;
calls.length = 0;
await assert.rejects(
  () => toolDeleteBranch(env, {
    repo: "the9ball/.dotfiles", branch: "feature-y", expected_oid: SHA_B,
  }),
  /branch head mismatch/
);
assert.equal(deleteCalls().length, 0);
assert.equal(graphqlCalls().length, 0);
assert.equal(store.branches["feature-y"], SHA_A);
// OID の形式が不正なら拒否
await assert.rejects(
  () => toolDeleteBranch(env, { repo: "the9ball/.dotfiles", branch: "feature-y", expected_oid: "abc" }),
  /expected_oid/
);
console.log("delete branch oid mismatch PASS");

// ---- ブランチ削除: デフォルトブランチは拒否、存在しないブランチも拒否 ----
await assert.rejects(
  () => toolDeleteBranch(env, {
    repo: "the9ball/.dotfiles", branch: "main", expected_oid: SHA_B,
  }),
  /default branch/
);
assert.equal(store.branches.main, SHA_B);
// 完全修飾名 (refs/heads/main) も、デフォルトブランチ照合を抜ける別表記として拒否
await assert.rejects(
  () => toolDeleteBranch(env, {
    repo: "the9ball/.dotfiles", branch: "refs/heads/main", expected_oid: SHA_B,
  }),
  /unqualified branch name/
);
assert.equal(store.branches.main, SHA_B);
await assert.rejects(
  () => toolDeleteBranch(env, {
    repo: "the9ball/.dotfiles", branch: "no-such-branch", expected_oid: SHA_A,
  }),
  /branch not found/
);
await assert.rejects(
  () => toolDeleteBranch(env, {
    repo: "the9ball/sandbox", branch: "feature-y", expected_oid: SHA_A,
  }),
  /installation/
);
assert.equal(deleteCalls().length, 0);
console.log("delete branch guards PASS");

// ---- ブランチ削除: 削除後に ref が残っていたら結果不明として扱う ----
deleteKeepsRef = true;
await assert.rejects(
  () => toolDeleteBranch(env, {
    repo: "the9ball/.dotfiles", branch: "feature-y", expected_oid: SHA_A,
  }),
  /still exists/
);
deleteKeepsRef = false;
assert.equal(store.branches["feature-y"], SHA_A);
console.log("delete branch verification PASS");

// ---- ブランチ削除: open な PR が head / base として使っているブランチは拒否 ----
store.branches["pr-head-branch"] = SHA_A;
store.pulls[11] = { id: 902, number: 11, state: "open", merged_at: null, html_url: "https://github.com/the9ball/.dotfiles/pull/11", user: { login: BOT_LOGIN }, head: { ref: "pr-head-branch" }, base: { ref: "main" } };
calls.length = 0;
await assert.rejects(
  () => toolDeleteBranch(env, {
    repo: "the9ball/.dotfiles", branch: "pr-head-branch", expected_oid: SHA_A,
  }),
  /used by open pull request/
);
assert.equal(graphqlCalls().length, 0);
assert.equal(store.branches["pr-head-branch"], SHA_A);
store.branches["pr-base-branch"] = SHA_A;
store.pulls[12] = { id: 903, number: 12, state: "open", merged_at: null, html_url: "https://github.com/the9ball/.dotfiles/pull/12", user: { login: BOT_LOGIN }, head: { ref: "some-other-branch" }, base: { ref: "pr-base-branch" } };
await assert.rejects(
  () => toolDeleteBranch(env, {
    repo: "the9ball/.dotfiles", branch: "pr-base-branch", expected_oid: SHA_A,
  }),
  /used by open pull request/
);
assert.equal(graphqlCalls().length, 0);
assert.equal(store.branches["pr-base-branch"], SHA_A);
// 閉じた PR が head として使っているブランチは削除できる
store.branches["pr-ten-branch"] = SHA_A;
const deletedClosedPrBranch = await toolDeleteBranch(env, {
  repo: "the9ball/.dotfiles", branch: "pr-ten-branch", expected_oid: SHA_A,
});
assert.equal(deletedClosedPrBranch.deleted, true);
assert.ok(!("pr-ten-branch" in store.branches));
console.log("delete branch open pull request use PASS");

// ---- ブランチ削除: 使用状況の照会応答が配列でなければ使用状況を確認できないとして拒否 ----
store.branches["feature-badlist"] = SHA_A;
calls.length = 0;
pullListOverride = () => jsonResponse(200, { message: "not a list" });
await assert.rejects(
  () => toolDeleteBranch(env, {
    repo: "the9ball/.dotfiles", branch: "feature-badlist", expected_oid: SHA_A,
  }),
  /could not confirm whether open pull requests use this branch/
);
pullListOverride = null;
assert.equal(graphqlCalls().length, 0);
assert.equal(store.branches["feature-badlist"], SHA_A);
console.log("delete branch malformed usage list PASS");

// ---- ブランチ削除: 照会応答の ref 名が対象と違う場合は拒否 (削除を実行しない) ----
store.branches["feature-refname"] = SHA_A;
calls.length = 0;
refNameOverride = "refs/heads/some-other-branch";
await assert.rejects(
  () => toolDeleteBranch(env, {
    repo: "the9ball/.dotfiles", branch: "feature-refname", expected_oid: SHA_A,
  }),
  /did not confirm the requested ref/
);
refNameOverride = null;
assert.equal(graphqlCalls().length, 0);
assert.equal(store.branches["feature-refname"], SHA_A);
console.log("delete branch ref name verification PASS");

// ---- ブランチ削除: 照合の後に先端が動いたら、動いた先端を消さず拒否する ----
store.branches["feature-race"] = SHA_A;
calls.length = 0;
auditPuts.length = 0;
moveHeadBeforeMutation = SHA_B;
await assert.rejects(
  () => toolDeleteBranch(envAudit, {
    repo: "the9ball/.dotfiles", branch: "feature-race", expected_oid: SHA_A,
  }),
  /branch deletion failed/
);
assert.equal(store.branches["feature-race"], SHA_B);
assert.equal(deleteCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("delete branch head moved race PASS");

// ---- ブランチ削除: 削除後の再確認が不正な 200 ({}) を返したら結果不明 ----
store.branches["feature-badcheck"] = SHA_A;
auditPuts.length = 0;
mutationApplied = false;
postDeleteRefBehavior = "empty200";
await assert.rejects(
  () => toolDeleteBranch(envAudit, {
    repo: "the9ball/.dotfiles", branch: "feature-badcheck", expected_oid: SHA_A,
  }),
  /outcome is unknown/
);
postDeleteRefBehavior = null;
mutationApplied = false;
assert.equal(auditPuts.length, 0);
console.log("delete branch malformed post-check PASS");

// ---- ブランチ削除: 削除後の再確認で通信が切れたら結果不明 ----
store.branches["feature-netfail"] = SHA_A;
auditPuts.length = 0;
mutationApplied = false;
postDeleteRefBehavior = "throw";
await assert.rejects(
  () => toolDeleteBranch(envAudit, {
    repo: "the9ball/.dotfiles", branch: "feature-netfail", expected_oid: SHA_A,
  }),
  /outcome is unknown/
);
postDeleteRefBehavior = null;
mutationApplied = false;
assert.equal(auditPuts.length, 0);
console.log("delete branch post-check transport failure PASS");

// ---- handleMcp の分岐: github_close_pull_request が実際にクローズへ届く ----
store.pulls[9].state = "open";
const mcpReq = (msg) => ({ json: async () => msg });
const routedClose = await handleMcp(env, mcpReq({
  jsonrpc: "2.0", id: 1, method: "tools/call",
  params: { name: "github_close_pull_request", arguments: { repo: "the9ball/.dotfiles", number: 9 } },
}));
assert.equal(routedClose.result.isError, undefined);
const routedCloseOut = JSON.parse(routedClose.result.content[0].text);
assert.equal(routedCloseOut.state, "closed");
assert.equal(routedCloseOut.changed, true);
assert.equal(store.pulls[9].state, "closed");
// github_update_comment も handleMcp 経由で届く
const routedEdit = await handleMcp(env, mcpReq({
  jsonrpc: "2.0", id: 2, method: "tools/call",
  params: {
    name: "github_update_comment",
    arguments: {
      repo: "the9ball/.dotfiles", comment_id: 5001, body: "routed edit",
      expected_body_sha256: sha256(store.comments[5001].body),
    },
  },
}));
assert.equal(routedEdit.result.isError, undefined);
assert.equal(JSON.parse(routedEdit.result.content[0].text).id, 5001);
assert.equal(store.comments[5001].body, "routed edit");
console.log("handleMcp routes PASS");

console.log("edit-close-delete-tools test PASS (all)");
