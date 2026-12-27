import assert from "node:assert";

// src/index.js からツール実装と TOOLS を取り出す (export していないため該当範囲を評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("function jsonRpcResult");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ toolGetCapabilities, parseAllowlist, TOOLS });";
const { toolGetCapabilities, parseAllowlist, TOOLS } = eval(code);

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
