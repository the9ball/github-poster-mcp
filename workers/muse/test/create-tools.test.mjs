import { generateKeyPairSync } from "node:crypto";
import assert from "node:assert";

// src/index.js からツール実装を取り出す (export していないため該当範囲を評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("const DECLARATION_PROPERTIES");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ toolCreateIssue, toolCreatePullRequest, buildFooter, requireDeclaration, FOOTER_MARKER });";
const { toolCreateIssue, toolCreatePullRequest, buildFooter, requireDeclaration, FOOTER_MARKER } =
  eval(code);

// ---- テスト用 env と fetch スタブ ----
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  ALLOWED_REPOS: "the9ball/.dotfiles,the9ball/github-poster-mcp",
  GITHUB_APP_ID: "6405395",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
  GITHUB_INSTALLATION_ID: "12345",
  AGENT_NAME: "muse",
};

const calls = [];
function jsonResponse(status, obj) {
  return { ok: status >= 200 && status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}
globalThis.fetch = async (url, opts = {}) => {
  calls.push({ url, opts });
  if (url.includes("/access_tokens")) {
    return jsonResponse(201, { token: "test-token", expires_at: new Date(Date.now() + 3600e3).toISOString() });
  }
  if (url.endsWith("/repos/the9ball/.dotfiles") && (opts.method || "GET") === "GET") {
    return jsonResponse(200, { default_branch: "main" });
  }
  if (url.endsWith("/repos/the9ball/.dotfiles/issues")) {
    return jsonResponse(201, { id: 111, number: 42, html_url: "https://github.com/the9ball/.dotfiles/issues/42", user: { login: "the9ball-muse-agent[bot]" } });
  }
  if (url.endsWith("/repos/the9ball/.dotfiles/pulls")) {
    return jsonResponse(201, { id: 222, number: 7, html_url: "https://github.com/the9ball/.dotfiles/pull/7", user: { login: "the9ball-muse-agent[bot]" }, head: { ref: "feat-x" }, base: { ref: "main" } });
  }
  throw new Error(`unexpected fetch: ${opts.method || "GET"} ${url}`);
};

const DECL = { task_id: "TASK-1", implemented_by: "Muse", involved_ais: ["Muse", "Dot"] };

// ---- フッター書式 (固定) ----
const expectedFooter = [
  "",
  "---",
  "",
  FOOTER_MARKER,
  "task_id: TASK-1",
  "Implemented by: Muse",
  "Involved AIs: Muse, Dot",
].join("\n");
assert.equal(FOOTER_MARKER, "<!-- github-poster-mcp:footer -->");
assert.equal(buildFooter(DECL), expectedFooter);
console.log("footer format PASS");

// ---- 申告バリデーション ----
assert.throws(() => requireDeclaration({ implemented_by: "Muse", involved_ais: ["Muse"] }), /task_id/);
assert.throws(() => requireDeclaration({ task_id: "T", involved_ais: ["Muse"] }), /implemented_by/);
assert.throws(() => requireDeclaration({ task_id: "T", implemented_by: "Muse" }), /involved_ais/);
assert.throws(() => requireDeclaration({ task_id: "T", implemented_by: "Muse", involved_ais: [] }), /involved_ais/);
assert.throws(() => requireDeclaration({ task_id: "T", implemented_by: "Muse", involved_ais: "Muse" }), /involved_ais/);
assert.throws(() => requireDeclaration({ task_id: "T\nX", implemented_by: "Muse", involved_ais: ["Muse"] }), /task_id/);
// 空白のみの値は実質空として拒否する
assert.throws(() => requireDeclaration({ task_id: "   ", implemented_by: "Muse", involved_ais: ["Muse"] }), /task_id/);
assert.throws(() => requireDeclaration({ task_id: "T", implemented_by: "  ", involved_ais: ["Muse"] }), /implemented_by/);
assert.throws(() => requireDeclaration({ task_id: "T", implemented_by: "Muse", involved_ais: [" "] }), /involved_ais/);
// 実装者が involved_ais に含まれない場合は拒否する (自動補完はしない)
assert.throws(() => requireDeclaration({ task_id: "T", implemented_by: "Muse", involved_ais: ["Dot"] }), /implemented_by must be included in involved_ais/);
assert.deepEqual(requireDeclaration(DECL), DECL);
console.log("declaration validation PASS");

// ---- Issue 作成: 正常系 ----
calls.length = 0;
const issue = await toolCreateIssue(env, { repo: "the9ball/.dotfiles", title: "t", body: "hello", ...DECL });
assert.equal(issue.number, 42);
const issuePost = calls.find((c) => c.url.endsWith("/issues"));
assert.ok(issuePost, "issue POST called");
assert.equal(issuePost.opts.headers.Authorization, "Bearer test-token");
const issuePayload = JSON.parse(issuePost.opts.body);
assert.equal(issuePayload.title, "t");
assert.equal(issuePayload.body, "hello" + expectedFooter);
console.log("create issue PASS");

// ---- Issue 作成: 拒否系 (GitHub へは投げない) ----
calls.length = 0;
await assert.rejects(() => toolCreateIssue(env, { repo: "the9ball/sandbox", title: "t", body: "b", ...DECL }), /allowlist/);
await assert.rejects(() => toolCreateIssue(env, { repo: "the9ball/.dotfiles", title: "t", body: "b", implemented_by: "Muse", involved_ais: ["Muse"] }), /task_id/);
await assert.rejects(() => toolCreateIssue(env, { repo: "the9ball/.dotfiles", title: "t", body: "b", task_id: " ", implemented_by: "Muse", involved_ais: ["Muse"] }), /task_id/);
await assert.rejects(() => toolCreateIssue(env, { repo: "the9ball/.dotfiles", title: "", body: "b", ...DECL }), /title/);
assert.equal(calls.filter((c) => c.url.endsWith("/issues")).length, 0, "no issue POST on rejection");
console.log("create issue rejection PASS");

// ---- PR 作成: base 明示 ----
calls.length = 0;
const pr = await toolCreatePullRequest(env, { repo: "the9ball/.dotfiles", title: "p", body: "pb", head: "feat-x", base: "main", ...DECL });
assert.equal(pr.number, 7);
const prPayload = JSON.parse(calls.find((c) => c.url.endsWith("/pulls")).opts.body);
assert.equal(prPayload.head, "feat-x");
assert.equal(prPayload.base, "main");
assert.equal(prPayload.draft, true);
assert.equal(prPayload.body, "pb" + expectedFooter);
console.log("create pull request (explicit base) PASS");

// ---- PR 作成: base 省略時はデフォルトブランチ ----
calls.length = 0;
await toolCreatePullRequest(env, { repo: "the9ball/.dotfiles", title: "p", body: "pb", head: "feat-x", ...DECL });
assert.ok(calls.some((c) => c.url.endsWith("/repos/the9ball/.dotfiles") && (c.opts.method || "GET") === "GET"), "repo lookup called");
const defaultBasePayload = JSON.parse(calls.find((c) => c.url.endsWith("/pulls")).opts.body);
assert.equal(defaultBasePayload.base, "main");
assert.equal(defaultBasePayload.draft, true);
console.log("create pull request (default base) PASS");

// ---- PR 作成: 拒否系 ----
calls.length = 0;
await assert.rejects(() => toolCreatePullRequest(env, { repo: "the9ball/sandbox", title: "p", body: "b", head: "feat-x", ...DECL }), /allowlist/);
await assert.rejects(() => toolCreatePullRequest(env, { repo: "the9ball/.dotfiles", title: "p", body: "b", head: "feat-x", task_id: "T", implemented_by: "Muse", involved_ais: [] }), /involved_ais/);
await assert.rejects(() => toolCreatePullRequest(env, { repo: "the9ball/.dotfiles", title: "p", body: "b", head: "feat-x", task_id: "T", implemented_by: "Muse", involved_ais: [" "] }), /involved_ais/);
await assert.rejects(() => toolCreatePullRequest(env, { repo: "the9ball/.dotfiles", title: "p", body: "b", head: "feat-x", task_id: "T", implemented_by: "Muse", involved_ais: ["Dot"] }), /implemented_by must be included in involved_ais/);
await assert.rejects(() => toolCreatePullRequest(env, { repo: "the9ball/.dotfiles", title: "p", body: "b", head: "bad branch", ...DECL }), /head/);
assert.equal(calls.filter((c) => c.url.endsWith("/pulls")).length, 0, "no pulls POST on rejection");
console.log("create pull request rejection PASS");

console.log("create-tools test PASS (all)");
