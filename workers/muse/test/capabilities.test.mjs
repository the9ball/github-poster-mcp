import { generateKeyPairSync } from "node:crypto";
import assert from "node:assert";

// src/index.js からツール実装・TOOLS・handleMcp・fetch ハンドラを取り出す
// (export していないため末尾までを評価し、export default は変数へ置き換える)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
assert.ok(start >= 0, "extraction marker found");
const code = src.slice(start).replace("export default {", "const __defaultExport = {") +
  "\n;({ toolGetCapabilities, requireAllowedRepo, TOKEN_CACHE, TOOLS, handleMcp, __defaultExport });";
const { toolGetCapabilities, requireAllowedRepo, TOKEN_CACHE, TOOLS, handleMcp, __defaultExport } = eval(code);

const env = {};
TOKEN_CACHE.token = "mock";
TOKEN_CACHE.expiresAt = Date.now() + 3600000;
let changeTotal = false;
let names = Array.from({ length: 101 }, (_, i) => `owner/repo-${i}`);
globalThis.fetch = async (url, opts) => {
  assert.equal(opts.method, "GET");
  assert.equal(opts.redirect, "manual");
  assert.equal(opts.headers.Authorization, "Bearer mock");
  const page = Number(new URL(url).searchParams.get("page"));
  assert.equal(url, `https://api.github.com/installation/repositories?per_page=100&page=${page}`);
  return Response.json({ total_count: changeTotal && page === 2 ? names.length + 1 : names.length,
    repositories: names.slice((page - 1) * 100, page * 100).map(full_name => ({ full_name })) });
};
assert.deepEqual((await toolGetCapabilities(env)).allowed_repos, names);
// Keep both page lengths valid so only the cross-page total check can reject this.
changeTotal = true;
await assert.rejects(toolGetCapabilities(env), /inconsistent installation repository list/);
changeTotal = false;
names = ["owner_emu/MixedCase"];
assert.equal(await requireAllowedRepo(env, "OWNER_EMU/mixedcase"), names[0]);
names.push("owner_emu/mixedcase");
await assert.rejects(toolGetCapabilities(env), /invalid installation repository/);
names = [];
await assert.rejects(requireAllowedRepo(env, "owner_emu/MixedCase"), /not in installation/);
assert.deepEqual((await toolGetCapabilities(env)).allowed_repos, []);
names = ["the9ball/fxtwitter-mcp"];
const caps = await toolGetCapabilities(env);
assert.deepEqual(caps.allowed_repos, names);
assert.equal(caps.agent, "muse");
assert.deepEqual(caps.tools, TOOLS.map(t => t.name));
assert.ok(caps.tools.includes("github_get_capabilities"));
assert.equal(caps.tools.length, 30);
assert.ok(caps.tools.includes("github_minimize_comments") && caps.tools.includes("github_unminimize_comments"));
const initialized = await handleMcp(env, { json: async () => ({ jsonrpc: "2.0", id: 1, method: "initialize" }) });
assert.equal(initialized.result.serverInfo.version, "0.2.14");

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
console.log("capabilities: worker fetch auth PASS");

globalThis.fetch = async () => Response.json({ total_count: 2, repositories: [] });
await assert.rejects(toolGetCapabilities(env), /inconsistent/);
globalThis.fetch = async () => Response.redirect("https://example.invalid/", 302);
await assert.rejects(toolGetCapabilities(env), /failed: 302/);
globalThis.fetch = async () => new Response(null, { status: 403 });
await assert.rejects(toolGetCapabilities(env), /failed: 403/);

TOKEN_CACHE.token = null;
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const app = { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }) };
globalThis.fetch = async url => {
  assert.equal(url, "https://api.github.com/app/installations");
  return Response.json([{ id: 1 }, { id: 2 }]);
};
await assert.rejects(toolGetCapabilities(app), /GITHUB_INSTALLATION_ID/);

globalThis.fetch = async () => assert.fail("invalid installation ID must not be sent to GitHub");
await assert.rejects(toolGetCapabilities({ ...app, GITHUB_INSTALLATION_ID: "1/2" }), /invalid installation ID/);

const installationRequests = [];
globalThis.fetch = async (url, options) => {
  installationRequests.push(url);
  if (url === "https://api.github.com/app/installations") return Response.json([{ id: 42 }]);
  if (url === "https://api.github.com/app/installations/42/access_tokens") {
    assert.equal(options.method, "POST");
    return Response.json({ token: "selected", expires_at: new Date(Date.now() + 3600000).toISOString() });
  }
  assert.equal(url, "https://api.github.com/installation/repositories?per_page=100&page=1");
  assert.equal(options.headers.Authorization, "Bearer selected");
  return Response.json({ total_count: 0, repositories: [] });
};
assert.deepEqual((await toolGetCapabilities(app)).allowed_repos, []);
assert.equal(installationRequests.length, 3);
