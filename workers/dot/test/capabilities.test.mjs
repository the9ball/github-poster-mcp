import assert from "node:assert";

// src/index.js からツール実装・TOOLS・handleMcp を取り出す
// (export していないため handleMcp の直後までを評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("const McpApiHandler");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ toolGetCapabilities, parseAllowlist, TOOLS, handleMcp });";
const { toolGetCapabilities, parseAllowlist, TOOLS, handleMcp } = eval(code);

// 副作用の検証: capabilities は fetch を一切呼ばない
let fetchCalls = 0;
globalThis.fetch = async () => { fetchCalls++; throw new Error("fetch must not be called"); };

// ---- allowlist の反映 ----
const env = { ALLOWED_REPOS: "the9ball/.dotfiles, the9ball/github-poster-mcp", AGENT_NAME: "dot" };
const caps = toolGetCapabilities(env);
assert.equal(caps.agent, "dot");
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
assert.equal(empty.agent, "dot");
assert.equal(fetchCalls, 0);
console.log("capabilities: empty allowlist PASS");

// ---- handleMcp 経由の tools/call (ディスパッチの分岐を通し、監査ログを書かない) ----
let auditPuts = 0;
const auditEnv = { ...env, AUDIT: { put: async () => { auditPuts++; } } };
const mcpReq = (msg) => ({ json: async () => msg });
const routed = await handleMcp(auditEnv, mcpReq({
  jsonrpc: "2.0", id: 1, method: "tools/call",
  params: { name: "github_get_capabilities", arguments: {} },
}), { login: "the9ball" });
assert.equal(routed.error, undefined);
assert.equal(routed.result.isError, undefined);
assert.deepEqual(JSON.parse(routed.result.content[0].text), caps);
assert.equal(auditPuts, 0);
assert.equal(fetchCalls, 0);
console.log("capabilities: handleMcp route PASS");
