import { generateKeyPairSync } from "node:crypto";
import assert from "node:assert";

// src/index.js からツール実装を取り出す
// (export していないため handleMcp の直後までを評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("const McpApiHandler");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ toolForceUpdateBranch, handleMcp });";
const { toolForceUpdateBranch, handleMcp } = eval(code);

// ---- テスト用 env と fetch スタブ (対象の状態を保持する) ----
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  GITHUB_APP_ID: "6405974",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
  GITHUB_INSTALLATION_ID: "67890",
  AGENT_NAME: "dot",
};
const props = { login: "the9ball" };

const SHA_MAIN = "a".repeat(40);
const SHA_OLD = "b".repeat(40);
const SHA_NEW = "c".repeat(40);
const SHA_OTHER = "e".repeat(40);
const SHA_MISSING = "f".repeat(40);

const store = { branches: {}, commits: new Set() };
function resetStore() {
  store.branches = { main: SHA_MAIN, "rebase-me": SHA_OLD };
  store.commits = new Set([SHA_MAIN, SHA_OLD, SHA_NEW, SHA_OTHER]);
}
resetStore();

const calls = [];
let repoOverride = null;
let refOverride = null;
let commitOverride = null;
let graphqlOverride = null;
let moveHeadBeforeMutation = null;
let postUpdateRefBehavior = null;
let mutationApplied = false;
function jsonResponse(status, obj) {
  return { ok: status >= 200 && status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}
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
  if (url === "https://api.github.com/repos/the9ball/.dotfiles" && method === "GET") {
    if (repoOverride) return repoOverride();
    return jsonResponse(200, { default_branch: "main", node_id: "REPO_NODE_ID" });
  }
  const refMatch = url.match(/^https:\/\/api\.github\.com\/repos\/the9ball\/\.dotfiles\/git\/ref\/heads\/(.+)$/);
  if (refMatch && method === "GET") {
    if (mutationApplied && postUpdateRefBehavior) return postUpdateRefBehavior();
    if (refOverride) return refOverride();
    const branch = decodeURIComponent(refMatch[1]);
    const sha = store.branches[branch];
    if (!sha) return jsonResponse(404, { message: "Not Found" });
    return jsonResponse(200, { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } });
  }
  const commitMatch = url.match(/^https:\/\/api\.github\.com\/repos\/the9ball\/\.dotfiles\/git\/commits\/([0-9a-fA-F]{40})$/);
  if (commitMatch && method === "GET") {
    if (commitOverride) return commitOverride();
    const oid = commitMatch[1].toLowerCase();
    if (!store.commits.has(oid)) return jsonResponse(404, { message: "Not Found" });
    return jsonResponse(200, { sha: oid });
  }
  if (url === "https://api.github.com/graphql" && method === "POST") {
    const payload = JSON.parse(opts.body);
    if (graphqlOverride) return graphqlOverride(payload);
    assert.ok(typeof payload.query === "string" && payload.query.includes("updateRefs"), "graphql query is updateRefs");
    const input = payload.variables.input;
    assert.equal(input.repositoryId, "REPO_NODE_ID");
    const refUpdate = input.refUpdates[0];
    const branch = refUpdate.name.replace(/^refs\/heads\//, "");
    if (moveHeadBeforeMutation) {
      // 照合 (GET) の後、mutation の前に別経路で先端が動いた状況を再現する
      store.branches[branch] = moveHeadBeforeMutation;
      moveHeadBeforeMutation = null;
    }
    if (store.branches[branch] !== refUpdate.beforeOid) {
      return jsonResponse(200, {
        data: { updateRefs: null },
        errors: [{ type: "STALE_DATA", message: "Invalid beforeOid: the ref has moved" }],
      });
    }
    store.branches[branch] = refUpdate.afterOid;
    mutationApplied = true;
    return jsonResponse(200, { data: { updateRefs: { clientMutationId: null } } });
  }
  throw new Error(`unexpected fetch: ${method} ${url}`);
};
const graphqlCalls = () => calls.filter((c) => c.url === "https://api.github.com/graphql");

const auditPuts = [];
const auditValues = [];
const envAudit = { ...env, AUDIT: { put: async (k, v) => { auditPuts.push(k); auditValues.push(v); } } };
function resetState() {
  resetStore();
  calls.length = 0;
  auditPuts.length = 0;
  auditValues.length = 0;
  repoOverride = null;
  refOverride = null;
  commitOverride = null;
  graphqlOverride = null;
  moveHeadBeforeMutation = null;
  postUpdateRefBehavior = null;
  mutationApplied = false;
}

// ---- force 更新: 正常系 ----
resetState();
const updated = await toolForceUpdateBranch(envAudit, {
  repo: "the9ball/.dotfiles", branch: "rebase-me",
  expected_oid: SHA_OLD, new_oid: SHA_NEW, task_id: "TEST-1",
}, props);
assert.equal(updated.changed, true);
assert.equal(updated.branch, "rebase-me");
assert.equal(updated.previous_oid, SHA_OLD);
assert.equal(updated.oid, SHA_NEW);
assert.equal(store.branches["rebase-me"], SHA_NEW);
assert.equal(graphqlCalls().length, 1);
const sentInput = JSON.parse(graphqlCalls()[0].opts.body).variables.input;
assert.deepEqual(sentInput.refUpdates, [
  { name: "refs/heads/rebase-me", afterOid: SHA_NEW, beforeOid: SHA_OLD, force: true },
]);
assert.equal(auditPuts.length, 1);
const audit = JSON.parse(auditValues[0]);
assert.equal(audit.tool, "github_force_update_branch");
assert.equal(audit.branch, "rebase-me");
assert.equal(audit.previous_oid, SHA_OLD);
assert.equal(audit.oid, SHA_NEW);
assert.equal(audit.task_id, "TEST-1");
assert.equal(audit.oauth_login, "the9ball");
console.log("force update PASS");

// ---- force 更新: デフォルトブランチは拒否する ----
resetState();
await assert.rejects(
  () => toolForceUpdateBranch(envAudit, {
    repo: "the9ball/.dotfiles", branch: "main", expected_oid: SHA_MAIN, new_oid: SHA_NEW,
  }, props),
  /default branch cannot be force-updated/
);
assert.equal(store.branches.main, SHA_MAIN);
assert.equal(graphqlCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("force update default branch PASS");

// ---- force 更新: expected_oid が現在の先端と一致しない場合は拒否する ----
resetState();
await assert.rejects(
  () => toolForceUpdateBranch(envAudit, {
    repo: "the9ball/.dotfiles", branch: "rebase-me", expected_oid: SHA_OTHER, new_oid: SHA_NEW,
  }, props),
  /branch head mismatch/
);
assert.equal(store.branches["rebase-me"], SHA_OLD);
assert.equal(graphqlCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("force update expected oid mismatch PASS");

// ---- force 更新: 存在しない new_oid は拒否する ----
resetState();
await assert.rejects(
  () => toolForceUpdateBranch(envAudit, {
    repo: "the9ball/.dotfiles", branch: "rebase-me", expected_oid: SHA_OLD, new_oid: SHA_MISSING,
  }, props),
  /commit not found in the repository/
);
assert.equal(store.branches["rebase-me"], SHA_OLD);
assert.equal(graphqlCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("force update missing commit PASS");

// ---- force 更新: コミット照会が失敗・確認できない場合は書き込まない ----
resetState();
commitOverride = () => jsonResponse(500, { message: "Internal Server Error" });
await assert.rejects(
  () => toolForceUpdateBranch(envAudit, {
    repo: "the9ball/.dotfiles", branch: "rebase-me", expected_oid: SHA_OLD, new_oid: SHA_NEW,
  }, props),
  /commit lookup failed: 500/
);
commitOverride = () => jsonResponse(200, { sha: SHA_OTHER });
await assert.rejects(
  () => toolForceUpdateBranch(envAudit, {
    repo: "the9ball/.dotfiles", branch: "rebase-me", expected_oid: SHA_OLD, new_oid: SHA_NEW,
  }, props),
  /did not confirm the requested commit/
);
commitOverride = () => jsonResponse(200, {});
await assert.rejects(
  () => toolForceUpdateBranch(envAudit, {
    repo: "the9ball/.dotfiles", branch: "rebase-me", expected_oid: SHA_OLD, new_oid: SHA_NEW,
  }, props),
  /did not confirm the requested commit/
);
commitOverride = null;
assert.equal(store.branches["rebase-me"], SHA_OLD);
assert.equal(graphqlCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("force update commit lookup failure PASS");

// ---- force 更新: 既に移動先を指している場合は冪等 (更新 API を呼ばず、監査も書かない) ----
resetState();
const unchanged = await toolForceUpdateBranch(envAudit, {
  repo: "the9ball/.dotfiles", branch: "rebase-me", expected_oid: SHA_OLD, new_oid: SHA_OLD,
}, props);
assert.equal(unchanged.changed, false);
assert.equal(unchanged.previous_oid, SHA_OLD);
assert.equal(unchanged.oid, SHA_OLD);
assert.equal(graphqlCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("force update idempotent PASS");

// ---- force 更新: 照合後に先端が動いた場合は STALE_DATA で拒否され、上書きしない ----
resetState();
moveHeadBeforeMutation = SHA_OTHER;
await assert.rejects(
  () => toolForceUpdateBranch(envAudit, {
    repo: "the9ball/.dotfiles", branch: "rebase-me", expected_oid: SHA_OLD, new_oid: SHA_NEW,
  }, props),
  /branch force update failed: Invalid beforeOid/
);
assert.equal(store.branches["rebase-me"], SHA_OTHER);
assert.equal(auditPuts.length, 0);
console.log("force update stale data PASS");

// ---- force 更新: 更新後の確認ができない場合は結果不明で、監査も書かない ----
resetState();
postUpdateRefBehavior = () => jsonResponse(200, {
  ref: "refs/heads/rebase-me", object: { sha: SHA_OTHER, type: "commit" },
});
await assert.rejects(
  () => toolForceUpdateBranch(envAudit, {
    repo: "the9ball/.dotfiles", branch: "rebase-me", expected_oid: SHA_OLD, new_oid: SHA_NEW,
  }, props),
  /outcome is unknown/
);
resetState();
postUpdateRefBehavior = () => jsonResponse(500, { message: "Internal Server Error" });
await assert.rejects(
  () => toolForceUpdateBranch(envAudit, {
    repo: "the9ball/.dotfiles", branch: "rebase-me", expected_oid: SHA_OLD, new_oid: SHA_NEW,
  }, props),
  /outcome is unknown/
);
resetState();
graphqlOverride = () => jsonResponse(200, { data: {} });
await assert.rejects(
  () => toolForceUpdateBranch(envAudit, {
    repo: "the9ball/.dotfiles", branch: "rebase-me", expected_oid: SHA_OLD, new_oid: SHA_NEW,
  }, props),
  /outcome is unknown/
);
graphqlOverride = null;
assert.equal(auditPuts.length, 0);
console.log("force update response verification PASS");

// ---- force 更新: 存在しないブランチは拒否する ----
resetState();
await assert.rejects(
  () => toolForceUpdateBranch(envAudit, {
    repo: "the9ball/.dotfiles", branch: "missing-branch", expected_oid: SHA_OLD, new_oid: SHA_NEW,
  }, props),
  /branch not found/
);
assert.equal(graphqlCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("force update nonexistent branch PASS");

// ---- force 更新: 入力検証と installation ----
await assert.rejects(
  () => toolForceUpdateBranch(env, { repo: "the9ball/sandbox", branch: "rebase-me", expected_oid: SHA_OLD, new_oid: SHA_NEW }, props),
  /installation/
);
await assert.rejects(
  () => toolForceUpdateBranch(env, { repo: "the9ball/.dotfiles", branch: "rebase-me", new_oid: SHA_NEW }, props),
  /expected_oid must be/
);
await assert.rejects(
  () => toolForceUpdateBranch(env, { repo: "the9ball/.dotfiles", branch: "rebase-me", expected_oid: SHA_OLD }, props),
  /new_oid must be/
);
await assert.rejects(
  () => toolForceUpdateBranch(env, { repo: "the9ball/.dotfiles", branch: "rebase-me", expected_oid: SHA_OLD, new_oid: "abc" }, props),
  /new_oid must be/
);
await assert.rejects(
  () => toolForceUpdateBranch(env, { repo: "the9ball/.dotfiles", branch: "refs/heads/rebase-me", expected_oid: SHA_OLD, new_oid: SHA_NEW }, props),
  /branch must be/
);
console.log("force update validation PASS");

// ---- handleMcp の分岐: github_force_update_branch が実際に届く ----
resetState();
const mcpReq = (msg) => ({ json: async () => msg });
const routed = await handleMcp(env, mcpReq({
  jsonrpc: "2.0", id: 1, method: "tools/call",
  params: {
    name: "github_force_update_branch",
    arguments: { repo: "the9ball/.dotfiles", branch: "rebase-me", expected_oid: SHA_OLD, new_oid: SHA_NEW },
  },
}), props);
assert.equal(routed.result.isError, undefined);
const routedOut = JSON.parse(routed.result.content[0].text);
assert.equal(routedOut.changed, true);
assert.equal(routedOut.oid, SHA_NEW);
console.log("handleMcp route PASS");

console.log("force-update-tools test PASS (all)");
