import { generateKeyPairSync } from "node:crypto";
import assert from "node:assert";

// src/index.js からツール実装・TOOLS・handleMcp を取り出す
// (export していないため handleMcp の直後までを評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("const McpApiHandler");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ toolGetCapabilities, requireAllowedRepo, TOKEN_CACHE, TOOLS, handleMcp });";
const { toolGetCapabilities, requireAllowedRepo, TOKEN_CACHE, TOOLS, handleMcp } = eval(code);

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
assert.equal(caps.agent, "dot");
assert.deepEqual(caps.tools, TOOLS.map(t => t.name));
const expectedTools = [
  "github_post_comment",
  "github_create_issue",
  "github_create_pull_request",
  "github_create_commit",
  "github_create_branch",
  "github_update_issue_body",
  "github_update_pull_request_body",
  "github_set_pull_request_draft",
  "github_close_issue",
  "github_update_comment",
  "github_close_pull_request",
  "github_delete_branch",
  "github_add_labels",
  "github_remove_label",
  "github_create_label",
  "github_change_pull_request_base",
  "github_merge_branch",
  "github_force_update_branch",
  "github_get_issue",
  "github_get_pull_request",
  "github_minimize_comments",
  "github_unminimize_comments",
  "github_list_issue_comments",
  "github_get_pull_request_checks",
  "github_get_file_contents",
  "github_get_branch",
  "github_list_workflow_runs",
  "github_get_workflow_run",
  "github_get_workflow_job_log",
  "github_get_capabilities",
];
assert.equal(caps.tools.length, 30);
assert.deepStrictEqual(caps.tools, expectedTools);
const listed = await handleMcp(env, { json: async () => ({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }, { login: "the9ball" });
assert.deepStrictEqual(listed.result.tools.map(t => t.name), expectedTools);
assert.deepEqual(listed.result.tools.find(t => t.name === "github_create_issue").inputSchema.required, ["repo", "title", "body", "task_id", "implemented_by", "involved_ais"]);
const initialized = await handleMcp(env, { json: async () => ({ jsonrpc: "2.0", id: 1, method: "initialize" }) }, { login: "the9ball" });
assert.equal(initialized.result.serverInfo.version, "0.2.14");
for (const [name, required] of [
  ["github_create_pull_request", ["repo", "title", "body", "head", "task_id", "implemented_by", "involved_ais"]],
  ["github_create_commit", ["repo", "branch", "message_headline", "task_id", "implemented_by", "involved_ais", "expected_head_oid"]],
  ["github_create_branch", ["repo", "branch", "from_ref", "task_id"]],
]) assert.deepEqual(listed.result.tools.find(t => t.name === name).inputSchema.required, required);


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
console.log("capabilities: handleMcp route PASS");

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
