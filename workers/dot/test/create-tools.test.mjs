import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Evaluate production code through the /mcp handler, after OAuthProvider
// has authenticated the request. OAuthProvider itself is unchanged and not
// exercised by this dependency-free offline test.
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("// ---- GitHub OAuth (上流 IdP) ----");
assert.ok(start >= 0 && end > start);
const { TOKEN_CACHE, McpApiHandler, extractDeclarationFooter } =
  eval(src.slice(start, end) + "\n;({ TOKEN_CACHE, McpApiHandler, extractDeclarationFooter });");
TOKEN_CACHE.token = "mock-installation-token";
TOKEN_CACHE.expiresAt = Date.now() + 3600e3;
const repo = "example/Test";
const issueUrl = "https://github.com/example/Test/issues/42";
const response = { id: 111, number: 42, html_url: issueUrl, user: { login: "example-dot-agent[bot]" } };
let issueResult = () => Response.json(response, { status: 201 });
let allowed = [repo];
const requests = [], audit = [];
const env = { AUDIT: { put: async (key, value) => audit.push({ key, entry: JSON.parse(value) }) } };
globalThis.fetch = async (url, opts) => {
  requests.push({ url, opts });
  assert.equal(opts.headers.Authorization, "Bearer mock-installation-token");
  if (url.startsWith("https://api.github.com/installation/repositories?")) {
    assert.equal(opts.method, "GET");
    assert.equal(opts.redirect, "manual");
    return Response.json({ total_count: allowed.length, repositories: allowed.map(full_name => ({ full_name })) });
  }
  assert.equal(url, "https://api.github.com/repos/example/Test/issues");
  assert.equal(opts.method, "POST");
  return issueResult();
};
const decl = { task_id: "TEST-33", implemented_by: "Dot", involved_ais: ["Dot", "Muse"] };
const args = { repo: "EXAMPLE/test", title: "test issue", body: "fixture body", ...decl };
const call = async (input, name = "github_create_issue") => {
  requests.length = 0;
  audit.length = 0;
  const res = await McpApiHandler.fetch(new Request("https://example.invalid/mcp", {
    method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } }),
  }), env, { props: { login: "test-owner" } });
  assert.equal(res.status, 200);
  const rpc = await res.json();
  assert.equal(rpc.id, 1);
  return rpc.result;
};
const postRequests = () => requests.filter(r => r.opts.method === "POST");
const footer = "---\n\n<!-- github-poster-mcp:footer -->\ntask_id: TEST-33\nImplemented by: Dot\nInvolved AIs: Dot, Muse";

for (const body of ["fixture body", "fixture body\n", "fixture body\n\n\n", "x\n\nRefs #33"]) {
  const result = await call({ ...args, body });
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(result.content[0].text), { id: 111, number: 42, url: issueUrl, user: "example-dot-agent[bot]" });
  assert.equal(requests.length, 2);
  assert.equal(postRequests().length, 1);
  const payload = JSON.parse(postRequests()[0].opts.body);
  assert.deepEqual(payload, { title: args.title, body: body.trimEnd() + "\n\n" + footer });
  assert.equal(extractDeclarationFooter(payload.body), footer);
  assert.equal(audit.length, 1);
  const { key, entry } = audit[0];
  const { ts, ...fields } = entry;
  assert.ok(Number.isFinite(Date.parse(ts)));
  assert.equal(key, `audit:${ts}:111`);
  assert.deepEqual(fields, { agent: "dot", tool: "github_create_issue", repo, number: 42, issue_id: 111, url: issueUrl, ...decl, oauth_login: "test-owner" });
}
console.log("create issue: MCP route, footer, OAuth audit PASS");

for (const [change, expected] of [
  [{ repo: "example/other" }, /installation/],
  [{ repo: "example/../Test" }, /installation/],
  [{ title: "" }, /title/], [{ title: "  " }, /title/], [{ title: "a\nb" }, /title/],
  [{ title: "t".repeat(257) }, /title/],
  [{ body: "" }, /body/], [{ body: null }, /body/], [{ body: "x".repeat(60001) }, /body/],
  [{ body: "x".repeat(60000) }, /body with footer/],
  [{ task_id: undefined }, /task_id/], [{ task_id: " " }, /task_id/],
  [{ task_id: "T\nX" }, /task_id/], [{ task_id: "T".repeat(129) }, /task_id/],
  [{ implemented_by: undefined }, /implemented_by/], [{ implemented_by: " " }, /implemented_by/],
  [{ implemented_by: "Dot\rMuse" }, /implemented_by/], [{ implemented_by: "a".repeat(201) }, /implemented_by/],
  [{ involved_ais: undefined }, /involved_ais/], [{ involved_ais: [] }, /involved_ais/],
  [{ involved_ais: "Dot" }, /involved_ais/], [{ involved_ais: ["Dot", " "] }, /involved_ais/],
  [{ involved_ais: ["Dot", "x\nY"] }, /involved_ais/], [{ involved_ais: ["Dot", "x".repeat(201)] }, /involved_ais/],
  [{ involved_ais: Array(21).fill("Dot") }, /involved_ais/],
  [{ involved_ais: ["Muse"] }, /implemented_by must be included/],
]) {
  const result = await call({ ...args, ...change });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, expected);
  assert.equal(postRequests().length, 0);
  assert.equal(audit.length, 0);
}
allowed = [];
const revoked = await call(args);
assert.equal(revoked.isError, true);
assert.match(revoked.content[0].text, /installation/);
assert.equal(postRequests().length, 0);
assert.equal(audit.length, 0);
allowed = [repo];
for (const name of ["github_create_pull_request", "github_create_commit", "github_create_branch"]) {
  const result = await call(args, name);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /unknown tool/);
  assert.equal(requests.length, 0);
  assert.equal(audit.length, 0);
}
console.log("create issue: validation, revoked installation, other creation tools denied PASS");

for (const [reply, expected] of [
  [() => Response.json({}, { status: 201 }), /outcome is unknown.*check before retrying/],
  [() => Response.json({ ...response, html_url: "https://github.com/example/other/issues/42" }, { status: 201 }), /outcome is unknown.*check before retrying/],
  [() => Response.json({ ...response, pull_request: {} }, { status: 201 }), /outcome is unknown.*check before retrying/],
  [() => new Response("", { status: 201 }), /outcome is unknown.*check before retrying/],
  [() => { throw new Error("network failed"); }, /outcome is unknown.*check before retrying/],
  [() => Response.json({ message: "gateway" }, { status: 502 }), /check before retrying/],
  [() => Response.json({ message: "validation" }, { status: 422 }), /failed: 422/],
]) {
  issueResult = reply;
  const result = await call(args);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, expected);
  if (expected.source.includes("422")) assert.doesNotMatch(result.content[0].text, /check before retrying/);
  assert.equal(postRequests().length, 1);
  assert.equal(audit.length, 0);
}
console.log("create issue: unknown outcome and API rejection PASS");
