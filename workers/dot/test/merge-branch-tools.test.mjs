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
  "\n;({ toolMergeBranch, handleMcp });";
const { toolMergeBranch, handleMcp } = eval(code);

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
const SHA_BASE = "b".repeat(40);
const SHA_HEAD = "c".repeat(40);
const SHA_MERGE = "d".repeat(40);
const SHA_OTHER = "e".repeat(40);

const store = { branches: {} };
function resetStore() {
  store.branches = { main: SHA_MAIN, "stack-1": SHA_BASE, upstream: SHA_HEAD };
}
resetStore();

const calls = [];
let repoOverride = null;
let refOverride = null;
let compareOverride = null;
let mergeOverride = null;
let comparisonMode = "ahead";
let afterHeadRefRead = null;
function jsonResponse(status, obj) {
  return { ok: status >= 200 && status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}
function comparisonPayload() {
  if (comparisonMode === "behind") {
    return {
      status: "behind", ahead_by: 0, behind_by: 1,
      base_commit: { sha: SHA_BASE },
      merge_base_commit: { sha: SHA_HEAD },
    };
  }
  return {
    status: "ahead", ahead_by: 1, behind_by: 0,
    base_commit: { sha: SHA_BASE },
    merge_base_commit: { sha: SHA_BASE },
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
  if (url === "https://api.github.com/repos/the9ball/.dotfiles" && method === "GET") {
    if (repoOverride) return repoOverride();
    return jsonResponse(200, { default_branch: "main" });
  }
  const refMatch = url.match(/^https:\/\/api\.github\.com\/repos\/the9ball\/\.dotfiles\/git\/ref\/heads\/(.+)$/);
  if (refMatch && method === "GET") {
    if (refOverride) return refOverride();
    const branch = decodeURIComponent(refMatch[1]);
    const sha = store.branches[branch];
    if (!sha) return jsonResponse(404, { message: "Not Found" });
    if (branch === "upstream" && afterHeadRefRead) { const cb = afterHeadRefRead; afterHeadRefRead = null; cb(); }
    return jsonResponse(200, { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } });
  }
  if (url === `https://api.github.com/repos/the9ball/.dotfiles/compare/${SHA_BASE}...${SHA_HEAD}` && method === "GET") {
    if (compareOverride) return compareOverride();
    return jsonResponse(200, comparisonPayload());
  }
  if (url === "https://api.github.com/repos/the9ball/.dotfiles/merges" && method === "POST") {
    if (mergeOverride) return mergeOverride(JSON.parse(opts.body));
    const payload = JSON.parse(opts.body);
    assert.deepEqual(payload, { base: "stack-1", head: SHA_HEAD });
    store.branches[payload.base] = SHA_MERGE;
    return jsonResponse(201, {
      sha: SHA_MERGE,
      html_url: "https://github.com/the9ball/.dotfiles/commit/" + SHA_MERGE,
      parents: [{ sha: SHA_BASE }, { sha: SHA_HEAD }],
    });
  }
  throw new Error(`unexpected fetch: ${method} ${url}`);
};
const mergeCalls = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/merges"));
const compareCalls = () => calls.filter((c) => c.url.includes("/compare/"));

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
  compareOverride = null;
  mergeOverride = null;
  comparisonMode = "ahead";
  afterHeadRefRead = null;
}

// ---- ブランチマージ: 正常系 ----
resetState();
const merged = await toolMergeBranch(envAudit, {
  repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream",
  expected_base_oid: SHA_BASE, task_id: "TEST-1",
}, props);
assert.equal(merged.changed, true);
assert.equal(merged.base, "stack-1");
assert.equal(merged.head, "upstream");
assert.equal(merged.base_oid, SHA_BASE);
assert.equal(merged.head_oid, SHA_HEAD);
assert.equal(merged.merge_commit_oid, SHA_MERGE);
assert.equal(store.branches["stack-1"], SHA_MERGE);
assert.equal(mergeCalls().length, 1);
assert.equal(compareCalls().length, 1);
assert.equal(auditPuts.length, 1);
const audit = JSON.parse(auditValues[0]);
assert.equal(audit.tool, "github_merge_branch");
assert.equal(audit.base, "stack-1");
assert.equal(audit.head, "upstream");
assert.equal(audit.base_oid, SHA_BASE);
assert.equal(audit.head_oid, SHA_HEAD);
assert.equal(audit.merge_commit_oid, SHA_MERGE);
assert.equal(audit.task_id, "TEST-1");
assert.equal(audit.oauth_login, "the9ball");
console.log("merge branch PASS");

// ---- ブランチマージ: デフォルトブランチへのマージは拒否する ----
resetState();
await assert.rejects(
  () => toolMergeBranch(envAudit, {
    repo: "the9ball/.dotfiles", base: "main", head: "upstream", expected_base_oid: SHA_MAIN,
  }, props),
  /default branch cannot be the merge target/
);
assert.equal(mergeCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("merge branch default target PASS");

// ---- ブランチマージ: 同じブランチ同士は拒否する ----
resetState();
await assert.rejects(
  () => toolMergeBranch(envAudit, {
    repo: "the9ball/.dotfiles", base: "stack-1", head: "stack-1", expected_base_oid: SHA_BASE,
  }, props),
  /different branches/
);
assert.equal(mergeCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("merge branch same branch PASS");

// ---- ブランチマージ: expected_base_oid が現在の先端と一致しない場合は拒否する ----
resetState();
await assert.rejects(
  () => toolMergeBranch(envAudit, {
    repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: SHA_OTHER,
  }, props),
  /base head mismatch/
);
assert.equal(compareCalls().length, 0);
assert.equal(mergeCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("merge branch expected oid mismatch PASS");

// ---- ブランチマージ: 既に取り込み済みなら冪等 (マージ API を呼ばず、監査も書かない) ----
resetState();
comparisonMode = "behind";
const unchanged = await toolMergeBranch(envAudit, {
  repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: SHA_BASE,
}, props);
assert.equal(unchanged.changed, false);
assert.equal(unchanged.merge_commit_oid, null);
assert.equal(unchanged.base_oid, SHA_BASE);
assert.equal(unchanged.head_oid, SHA_HEAD);
assert.equal(compareCalls().length, 1);
assert.equal(mergeCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("merge branch idempotent PASS");

// ---- ブランチマージ: 照会後にソースブランチが動いても、読み取った OID だけが対象になる ----
resetState();
comparisonMode = "behind";
afterHeadRefRead = () => { store.branches.upstream = SHA_OTHER; };
const pinned = await toolMergeBranch(envAudit, {
  repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: SHA_BASE,
}, props);
assert.equal(pinned.changed, false);
assert.equal(pinned.head_oid, SHA_HEAD);
assert.equal(compareCalls().length, 1);
assert.ok(compareCalls()[0].url.endsWith(`/compare/${SHA_BASE}...${SHA_HEAD}`));
assert.equal(mergeCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("merge branch source pinned PASS");

// ---- ブランチマージ: 競合 (409) はそのまま返し、自動解決しない ----
resetState();
mergeOverride = () => jsonResponse(409, { message: "Merge conflict" });
await assert.rejects(
  () => toolMergeBranch(envAudit, {
    repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: SHA_BASE,
  }, props),
  /branch merge failed: 409/
);
assert.equal(store.branches["stack-1"], SHA_BASE);
assert.equal(auditPuts.length, 0);
console.log("merge branch conflict PASS");

// ---- ブランチマージ: 応答が確認できない場合は結果不明で、監査も書かない ----
resetState();
mergeOverride = () => jsonResponse(201, {
  sha: SHA_MERGE, parents: [{ sha: SHA_BASE }],
});
await assert.rejects(
  () => toolMergeBranch(envAudit, {
    repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: SHA_BASE,
  }, props),
  /outcome is unknown/
);
mergeOverride = () => jsonResponse(201, {});
await assert.rejects(
  () => toolMergeBranch(envAudit, {
    repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: SHA_BASE,
  }, props),
  /outcome is unknown/
);
mergeOverride = () => jsonResponse(201, {
  sha: SHA_MERGE, parents: [{ sha: SHA_OTHER }, { sha: SHA_HEAD }],
});
await assert.rejects(
  () => toolMergeBranch(envAudit, {
    repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: SHA_BASE,
  }, props),
  /outcome is unknown/
);
mergeOverride = null;
assert.equal(auditPuts.length, 0);
console.log("merge branch response verification PASS");

// ---- ブランチマージ: 存在しないブランチは拒否する ----
resetState();
delete store.branches.upstream;
await assert.rejects(
  () => toolMergeBranch(envAudit, {
    repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: SHA_BASE,
  }, props),
  /head branch not found/
);
resetState();
delete store.branches["stack-1"];
await assert.rejects(
  () => toolMergeBranch(envAudit, {
    repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: SHA_BASE,
  }, props),
  /base branch not found/
);
assert.equal(mergeCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("merge branch nonexistent branch PASS");

// ---- ブランチマージ: 照会が失敗・確認できない場合は書き込まない ----
resetState();
refOverride = () => jsonResponse(500, { message: "Internal Server Error" });
await assert.rejects(
  () => toolMergeBranch(envAudit, {
    repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: SHA_BASE,
  }, props),
  /ref lookup failed: 500/
);
refOverride = () => jsonResponse(200, {});
await assert.rejects(
  () => toolMergeBranch(envAudit, {
    repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: SHA_BASE,
  }, props),
  /ref state is unknown/
);
refOverride = null;
compareOverride = () => jsonResponse(200, {
  status: "ahead", ahead_by: 0, behind_by: 0,
  base_commit: { sha: SHA_BASE }, merge_base_commit: { sha: SHA_BASE },
});
await assert.rejects(
  () => toolMergeBranch(envAudit, {
    repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: SHA_BASE,
  }, props),
  /did not consistently report/
);
compareOverride = () => jsonResponse(200, {
  status: "ahead", ahead_by: 1, behind_by: 0,
  base_commit: { sha: SHA_OTHER }, merge_base_commit: { sha: SHA_OTHER },
});
await assert.rejects(
  () => toolMergeBranch(envAudit, {
    repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: SHA_BASE,
  }, props),
  /did not confirm the requested branches/
);
compareOverride = () => jsonResponse(200, {
  status: "behind", ahead_by: 0, behind_by: 1,
  base_commit: { sha: SHA_BASE }, merge_base_commit: { sha: SHA_OTHER },
});
await assert.rejects(
  () => toolMergeBranch(envAudit, {
    repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: SHA_BASE,
  }, props),
  /did not confirm the head branch as an ancestor/
);
compareOverride = null;
assert.equal(mergeCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("merge branch lookup failure PASS");

// ---- ブランチマージ: 入力検証と installation ----
await assert.rejects(
  () => toolMergeBranch(env, { repo: "the9ball/sandbox", base: "stack-1", head: "upstream", expected_base_oid: SHA_BASE }, props),
  /installation/
);
await assert.rejects(
  () => toolMergeBranch(env, { repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream" }, props),
  /expected_base_oid must be/
);
await assert.rejects(
  () => toolMergeBranch(env, { repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: "abc" }, props),
  /expected_base_oid must be/
);
await assert.rejects(
  () => toolMergeBranch(env, { repo: "the9ball/.dotfiles", base: "refs/heads/stack-1", head: "upstream", expected_base_oid: SHA_BASE }, props),
  /base must be/
);
console.log("merge branch validation PASS");

// ---- handleMcp の分岐: github_merge_branch が実際に届く ----
resetState();
const mcpReq = (msg) => ({ json: async () => msg });
const routed = await handleMcp(env, mcpReq({
  jsonrpc: "2.0", id: 1, method: "tools/call",
  params: {
    name: "github_merge_branch",
    arguments: { repo: "the9ball/.dotfiles", base: "stack-1", head: "upstream", expected_base_oid: SHA_BASE },
  },
}), props);
assert.equal(routed.result.isError, undefined);
const routedOut = JSON.parse(routed.result.content[0].text);
assert.equal(routedOut.changed, true);
assert.equal(routedOut.merge_commit_oid, SHA_MERGE);
console.log("handleMcp route PASS");

console.log("merge-branch-tools test PASS (all)");
