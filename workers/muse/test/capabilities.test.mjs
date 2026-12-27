import assert from "node:assert";

// src/index.js からツール実装・TOOLS・handleMcp・fetch ハンドラを取り出す
// (export していないため末尾までを評価し、export default は変数へ置き換える)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
assert.ok(start >= 0, "extraction marker found");
const code = src.slice(start).replace("export default {", "const __defaultExport = {") +
  "\n;({ toolGetCapabilities, parseAllowlist, TOOLS, handleMcp, __defaultExport });";
const { toolGetCapabilities, parseAllowlist, TOOLS, handleMcp, __defaultExport } = eval(code);

// 副作用の検証: capabilities は fetch を一切呼ばない
let fetchCalls = 0;
globalThis.fetch = async () => { fetchCalls++; throw new Error("fetch must not be called"); };

// ---- allowlist の反映 ----
const env = { ALLOWED_REPOS: "the9ball/.dotfiles, the9ball/github-poster-mcp", AGENT_NAME: "muse" };
const caps = toolGetCapabilities(env);
assert.equal(caps.agent, "muse");
assert.deepEqual(caps.allowed_repos, ["the9ball/.dotfiles", "the9ball/github-poster-mcp"]);
assert.deepEqual(caps.allowed_repos, parseAllowlist(env));
// 未対応リポジトリは含まれない
assert.ok(!caps.allowed_repos.includes("the9ball/sandbox"));
assert.equal(fetchCalls, 0);
console.log("capabilities: allowlist reflected PASS");

// ---- ツール一覧 (github_get_capabilities 自身を含む全ツール) ----
assert.deepEqual(caps.tools, TOOLS.map((t) => t.name));
assert.ok(caps.tools.includes("github_get_capabilities"));
assert.equal(caps.tools.length, TOOLS.length);
console.log("capabilities: tool list PASS");

// ---- ALLOWED_REPOS 未設定時は空配列、agent は既定値 ----
const empty = toolGetCapabilities({});
assert.deepEqual(empty.allowed_repos, []);
assert.equal(empty.agent, "muse");
assert.equal(fetchCalls, 0);
console.log("capabilities: empty allowlist PASS");

// ---- handleMcp 経由の tools/call (ディスパッチの分岐を通し、監査ログを書かない) ----
let auditPuts = 0;
const auditEnv = { ...env, AUDIT: { put: async () => { auditPuts++; } } };
const mcpReq = (msg) => ({ json: async () => msg });
const routed = await handleMcp(auditEnv, mcpReq({
  jsonrpc: "2.0", id: 1, method: "tools/call",
  params: { name: "github_get_capabilities", arguments: {} },
}));
assert.equal(routed.error, undefined);
assert.equal(routed.result.isError, undefined);
assert.deepEqual(JSON.parse(routed.result.content[0].text), caps);
assert.equal(auditPuts, 0);
assert.equal(fetchCalls, 0);
console.log("capabilities: handleMcp route PASS");

// ---- fetch ハンドラ: 認証なしは 401、正しい Bearer では経由して返る ----
const workerEnv = { ...env, AGENT_TOKEN: "test-token" };
const noAuth = await __defaultExport.fetch(new Request("https://poster.example/mcp", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
}), workerEnv);
assert.equal(noAuth.status, 401);
const authed = await __defaultExport.fetch(new Request("https://poster.example/mcp", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
  body: JSON.stringify({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "github_get_capabilities", arguments: {} },
  }),
}), workerEnv);
assert.equal(authed.status, 200);
const authedBody = await authed.json();
assert.deepEqual(JSON.parse(authedBody.result.content[0].text), caps);
assert.equal(fetchCalls, 0);
console.log("capabilities: worker fetch auth PASS");
