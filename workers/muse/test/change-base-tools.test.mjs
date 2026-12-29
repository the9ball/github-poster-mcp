import { generateKeyPairSync } from "node:crypto";
import assert from "node:assert";

// src/index.js からツール実装を取り出す (export していないため該当範囲を評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("const DECLARATION_PROPERTIES");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ toolChangePullRequestBase });";
const { toolChangePullRequestBase } = eval(code);

// handleMcp の分岐テスト用に、末尾まで (TOOLS と handleMcp を含む) も取り出す
const mcpCode = src.slice(start).replace("export default {", "const __defaultExport = {") +
  "\n;({ handleMcp });";
const { handleMcp } = eval(mcpCode);

// ---- テスト用 env と fetch スタブ (対象の状態を保持する) ----
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  GITHUB_APP_ID: "6405395",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
  GITHUB_INSTALLATION_ID: "12345",
  AGENT_NAME: "muse",
};

const SHA_MAIN = "a".repeat(40);
const SHA_STACK = "b".repeat(40);
const SHA_FEATURE = "c".repeat(40);

const store = { pr: null, branches: {} };
function resetStore() {
  store.pr = {
    id: 700, number: 7, state: "open",
    html_url: "https://github.com/the9ball/.dotfiles/pull/7",
    base: { ref: "main", sha: SHA_MAIN },
    head: { ref: "feature-a", sha: SHA_FEATURE },
  };
  store.branches = { main: SHA_MAIN, "stack-base": SHA_STACK, "feature-a": SHA_FEATURE };
}
resetStore();

const calls = [];
let prGetOverride = null;
let refGetOverride = null;
let patchOverride = null;
function jsonResponse(status, obj) {
  return { ok: status >= 200 && status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}
function prSnapshot() {
  return {
    ...store.pr,
    base: { ...store.pr.base },
    head: { ...store.pr.head },
  };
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
  if (url === "https://api.github.com/repos/the9ball/.dotfiles/pulls/7" && method === "GET") {
    if (prGetOverride) return prGetOverride();
    return jsonResponse(200, prSnapshot());
  }
  if (url === "https://api.github.com/repos/the9ball/.dotfiles/pulls/7" && method === "PATCH") {
    if (patchOverride) return patchOverride(JSON.parse(opts.body));
    const payload = JSON.parse(opts.body);
    store.pr.base = { ref: payload.base, sha: store.branches[payload.base] };
    return jsonResponse(200, prSnapshot());
  }
  const refMatch = url.match(/^https:\/\/api\.github\.com\/repos\/the9ball\/\.dotfiles\/git\/ref\/heads\/(.+)$/);
  if (refMatch && method === "GET") {
    if (refGetOverride) return refGetOverride();
    const branch = decodeURIComponent(refMatch[1]);
    const sha = store.branches[branch];
    if (!sha) return jsonResponse(404, { message: "Not Found" });
    return jsonResponse(200, { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } });
  }
  throw new Error(`unexpected fetch: ${method} ${url}`);
};
const patchCalls = () => calls.filter((c) => c.method === "PATCH");

const auditPuts = [];
const auditValues = [];
const envAudit = { ...env, AUDIT: { put: async (k, v) => { auditPuts.push(k); auditValues.push(v); } } };

// ---- base 変更: 正常系 ----
resetStore();
calls.length = 0;
auditPuts.length = 0;
auditValues.length = 0;
const changed = await toolChangePullRequestBase(envAudit, {
  repo: "the9ball/.dotfiles", number: 7, base: "stack-base", expected_base: "main", task_id: "TEST-1",
});
assert.equal(changed.changed, true);
assert.equal(changed.base, "stack-base");
assert.equal(changed.head, "feature-a");
assert.equal(changed.id, 700);
assert.equal(store.pr.base.ref, "stack-base");
assert.equal(patchCalls().length, 1);
assert.deepEqual(JSON.parse(patchCalls()[0].opts.body), { base: "stack-base" });
assert.equal(auditPuts.length, 1);
const audit = JSON.parse(auditValues[0]);
assert.equal(audit.tool, "github_change_pull_request_base");
assert.equal(audit.base_from, "main");
assert.equal(audit.base_to, "stack-base");
assert.equal(audit.head, "feature-a");
assert.equal(audit.task_id, "TEST-1");
console.log("change base PASS");

// ---- base 変更: expected_base が現在の base と一致しない場合は拒否し、PATCH しない ----
resetStore();
calls.length = 0;
auditPuts.length = 0;
await assert.rejects(
  () => toolChangePullRequestBase(envAudit, {
    repo: "the9ball/.dotfiles", number: 7, base: "stack-base", expected_base: "stack-base",
  }),
  /base mismatch/
);
assert.equal(patchCalls().length, 0);
assert.equal(auditPuts.length, 0);
assert.equal(store.pr.base.ref, "main");
console.log("change base expected_base mismatch PASS");

// ---- base 変更: 存在しない base は拒否し、PATCH しない ----
resetStore();
calls.length = 0;
auditPuts.length = 0;
await assert.rejects(
  () => toolChangePullRequestBase(envAudit, {
    repo: "the9ball/.dotfiles", number: 7, base: "no-such-branch", expected_base: "main",
  }),
  /base branch not found/
);
assert.equal(patchCalls().length, 0);
assert.equal(auditPuts.length, 0);
assert.equal(store.pr.base.ref, "main");
console.log("change base nonexistent base PASS");

// ---- base 変更: 既に新しい base なら冪等 (PATCH せず、監査も書かない) ----
resetStore();
calls.length = 0;
auditPuts.length = 0;
const unchanged = await toolChangePullRequestBase(envAudit, {
  repo: "the9ball/.dotfiles", number: 7, base: "main", expected_base: "main",
});
assert.equal(unchanged.changed, false);
assert.equal(unchanged.base, "main");
assert.equal(unchanged.head, "feature-a");
assert.equal(patchCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("change base idempotent PASS");

// ---- base 変更: head ブランチ自身を base にはできない ----
resetStore();
calls.length = 0;
await assert.rejects(
  () => toolChangePullRequestBase(env, {
    repo: "the9ball/.dotfiles", number: 7, base: "feature-a", expected_base: "main",
  }),
  /own head branch/
);
assert.equal(patchCalls().length, 0);
assert.equal(store.pr.base.ref, "main");
console.log("change base head-as-base PASS");

// ---- base 変更: 応答が確認できない場合は結果不明で、監査も書かない ----
resetStore();
auditPuts.length = 0;
// 応答の base が古いまま
patchOverride = () => jsonResponse(200, {
  id: 700, number: 7, state: "open",
  html_url: "https://github.com/the9ball/.dotfiles/pull/7",
  base: { ref: "main", sha: SHA_MAIN }, head: { ref: "feature-a", sha: SHA_FEATURE },
});
await assert.rejects(
  () => toolChangePullRequestBase(envAudit, {
    repo: "the9ball/.dotfiles", number: 7, base: "stack-base", expected_base: "main",
  }),
  /outcome is unknown/
);
// 応答の head が変わっている
patchOverride = () => jsonResponse(200, {
  id: 700, number: 7, state: "open",
  html_url: "https://github.com/the9ball/.dotfiles/pull/7",
  base: { ref: "stack-base", sha: SHA_STACK }, head: { ref: "other-head", sha: SHA_FEATURE },
});
await assert.rejects(
  () => toolChangePullRequestBase(envAudit, {
    repo: "the9ball/.dotfiles", number: 7, base: "stack-base", expected_base: "main",
  }),
  /outcome is unknown/
);
// 応答が対象違い (番号違い)
patchOverride = () => jsonResponse(200, {
  id: 701, number: 8, state: "open",
  html_url: "https://github.com/the9ball/.dotfiles/pull/8",
  base: { ref: "stack-base", sha: SHA_STACK }, head: { ref: "feature-a", sha: SHA_FEATURE },
});
await assert.rejects(
  () => toolChangePullRequestBase(envAudit, {
    repo: "the9ball/.dotfiles", number: 7, base: "stack-base", expected_base: "main",
  }),
  /outcome is unknown/
);
patchOverride = null;
assert.equal(auditPuts.length, 0);
console.log("change base response verification PASS");

// ---- base 変更: base の存在照会が失敗・確認できない場合は書き込まない ----
resetStore();
calls.length = 0;
auditPuts.length = 0;
refGetOverride = () => jsonResponse(500, { message: "Internal Server Error" });
await assert.rejects(
  () => toolChangePullRequestBase(envAudit, {
    repo: "the9ball/.dotfiles", number: 7, base: "stack-base", expected_base: "main",
  }),
  /ref lookup failed: 500/
);
refGetOverride = () => jsonResponse(200, {});
await assert.rejects(
  () => toolChangePullRequestBase(envAudit, {
    repo: "the9ball/.dotfiles", number: 7, base: "stack-base", expected_base: "main",
  }),
  /ref state is unknown/
);
refGetOverride = () => { throw new Error("network down"); };
await assert.rejects(
  () => toolChangePullRequestBase(envAudit, {
    repo: "the9ball/.dotfiles", number: 7, base: "stack-base", expected_base: "main",
  }),
  /ref state is unknown/
);
refGetOverride = null;
assert.equal(patchCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("change base ref lookup failure PASS");

// ---- base 変更: 閉じている PR は拒否する ----
resetStore();
calls.length = 0;
prGetOverride = () => jsonResponse(200, { ...prSnapshot(), state: "closed" });
await assert.rejects(
  () => toolChangePullRequestBase(env, {
    repo: "the9ball/.dotfiles", number: 7, base: "stack-base", expected_base: "main",
  }),
  /only open pull requests/
);
prGetOverride = null;
assert.equal(patchCalls().length, 0);
console.log("change base closed PR PASS");

// ---- base 変更: 対象を確認できない応答は拒否する ----
resetStore();
prGetOverride = () => jsonResponse(200, { id: 700, number: 7, state: "open" });
await assert.rejects(
  () => toolChangePullRequestBase(env, {
    repo: "the9ball/.dotfiles", number: 7, base: "stack-base", expected_base: "main",
  }),
  /could not confirm the target pull request/
);
prGetOverride = null;
console.log("change base malformed target PASS");

// ---- base 変更: 入力検証と installation ----
await assert.rejects(
  () => toolChangePullRequestBase(env, { repo: "the9ball/sandbox", number: 7, base: "stack-base", expected_base: "main" }),
  /installation/
);
await assert.rejects(
  () => toolChangePullRequestBase(env, { repo: "the9ball/.dotfiles", number: 7, base: "refs/heads/main", expected_base: "main" }),
  /base must be/
);
await assert.rejects(
  () => toolChangePullRequestBase(env, { repo: "the9ball/.dotfiles", number: 7, base: "stack-base" }),
  /expected_base must be/
);
await assert.rejects(
  () => toolChangePullRequestBase(env, { repo: "the9ball/.dotfiles", number: 0, base: "stack-base", expected_base: "main" }),
  /number must be/
);
console.log("change base validation PASS");

// ---- handleMcp の分岐: github_change_pull_request_base が実際に届く ----
resetStore();
const mcpReq = (msg) => ({ json: async () => msg });
const routed = await handleMcp(env, mcpReq({
  jsonrpc: "2.0", id: 1, method: "tools/call",
  params: {
    name: "github_change_pull_request_base",
    arguments: { repo: "the9ball/.dotfiles", number: 7, base: "stack-base", expected_base: "main" },
  },
}));
assert.equal(routed.result.isError, undefined);
const routedOut = JSON.parse(routed.result.content[0].text);
assert.equal(routedOut.changed, true);
assert.equal(routedOut.base, "stack-base");
assert.equal(routedOut.head, "feature-a");
console.log("handleMcp route PASS");

console.log("change-base-tools test PASS (all)");
