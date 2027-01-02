import { generateKeyPairSync, createHash } from "node:crypto";
import assert from "node:assert";

// src/index.js からツール実装を取り出す
// (export していないため handleMcp の直後までを評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("const McpApiHandler");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ toolGetIssue, toolGetPullRequest, toolListIssueComments, toolGetPullRequestChecks, toolGetFileContents, toolGetBranch, handleMcp });";
const { toolGetIssue, toolGetPullRequest, toolListIssueComments, toolGetPullRequestChecks, toolGetFileContents, toolGetBranch, handleMcp } = eval(code);

// ---- テスト用 env と fetch スタブ ----
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  GITHUB_APP_ID: "6405974",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
  GITHUB_INSTALLATION_ID: "67890",
  AGENT_NAME: "dot",
};
const props = { login: "the9ball" };

const SHA_MAIN = "a".repeat(40);
const SHA_HEAD = "d".repeat(40);
const SHA_BASE = "e".repeat(40);
const SHA_OTHER = "b".repeat(40);
const SHA_THIRD = "c".repeat(40);
const SHA_FILE = "f".repeat(40);
const SHA_MANY = "9".repeat(40);
const SHA_NOTOTAL = "8".repeat(40);
const SHA_STATUS_MANY = "7".repeat(40);
const SHA_STATUS_NOTOTAL = "6".repeat(40);

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const gitBlobSha = (data) => { const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"); return createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`, "utf8"), buf])).digest("hex"); };

const ISSUE_7 = {
  id: 700, number: 7, html_url: "https://github.com/the9ball/.dotfiles/issues/7",
  title: "Bug report", body: "issue body text", state: "open", state_reason: null,
  labels: [{ name: "bug" }, { name: "muse-watch" }],
  assignees: [{ login: "the9ball" }], user: { login: "the9ball" }, comments: 2,
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", closed_at: null,
};
const PR_11 = {
  id: 1100, number: 11, html_url: "https://github.com/the9ball/.dotfiles/pull/11",
  title: "Add feature", body: "pr body", state: "open", draft: true,
  merged_at: null, mergeable: true, mergeable_state: "clean",
  head: { ref: "feature", sha: SHA_HEAD }, base: { ref: "main", sha: SHA_BASE },
  labels: [{ name: "enhancement" }], assignees: [], user: { login: "the9ball-dot-agent[bot]" },
  additions: 10, deletions: 2, changed_files: 3,
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", closed_at: null,
};
const PR_15 = { ...PR_11, id: 1500, number: 15, head: { ref: "broken-checks", sha: SHA_OTHER } };
const PR_16 = { ...PR_11, id: 1600, number: 16, head: { ref: "broken-status", sha: SHA_THIRD } };
const PR_17 = { ...PR_11, id: 1700, number: 17, head: { ref: "many-checks", sha: SHA_MANY } };
const PR_18 = { ...PR_11, id: 1800, number: 18, head: { ref: "no-total-count", sha: SHA_NOTOTAL } };
const PR_19 = { ...PR_11, id: 1900, number: 19, head: { ref: "many-statuses", sha: SHA_STATUS_MANY } };
const PR_20 = { ...PR_11, id: 2000, number: 20, head: { ref: "no-status-total", sha: SHA_STATUS_NOTOTAL } };

const calls = [];
const allCalls = [];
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
  allCalls.push({ url, opts, method });
  if (url.includes("/access_tokens")) {
    return jsonResponse(201, { token: "test-token", expires_at: new Date(Date.now() + 3600e3).toISOString() });
  }
  const R = "https://api.github.com/repos/the9ball/.dotfiles";
  if (url === `${R}/issues/7`) return jsonResponse(200, ISSUE_7);
  if (url === `${R}/issues/9`) return jsonResponse(200, { ...ISSUE_7, id: 900, number: 9, pull_request: { url: `${R}/pulls/9` } });
  if (url === `${R}/issues/13`) return jsonResponse(200, { ...ISSUE_7, number: 999 });
  if (url === `${R}/pulls/11`) return jsonResponse(200, PR_11);
  if (url === `${R}/pulls/15`) return jsonResponse(200, PR_15);
  if (url === `${R}/pulls/16`) return jsonResponse(200, PR_16);
  if (url === `${R}/pulls/17`) return jsonResponse(200, PR_17);
  if (url === `${R}/pulls/18`) return jsonResponse(200, PR_18);
  if (url === `${R}/pulls/19`) return jsonResponse(200, PR_19);
  if (url === `${R}/pulls/20`) return jsonResponse(200, PR_20);
  if (url === `${R}/pulls/22`) return jsonResponse(200, { ...PR_11, id: 2200, number: 999, head: { ref: "number-mismatch", sha: SHA_HEAD } });
  if (url.startsWith(`${R}/pulls/`)) return jsonResponse(404, { message: "Not Found" });
  if (url === "https://api.github.com/graphql") {
    assert.equal(opts.method, "POST");
    assert.equal(opts.redirect, "manual");
    const { query, variables } = JSON.parse(opts.body);
    assert.equal(query, "query($ids: [ID!]!) { nodes(ids: $ids) { __typename ... on IssueComment { id repository { nameWithOwner } issue { number } pullRequest { number } isMinimized minimizedReason } } }");
    assert.deepEqual(Object.keys(variables), ["ids"]);
    assert.ok(variables.ids.length <= 20 && variables.ids.length > 0);
    if (variables.ids.includes("PARTIAL")) return jsonResponse(200, {
      data: { nodes: [null] }, errors: [{ type: "FORBIDDEN" }],
    });
    return jsonResponse(200, { data: { nodes: variables.ids.map(id => ({
      id, __typename: "IssueComment", repository: { nameWithOwner: id === "N102" ? "other/repo" : "the9ball/.dotfiles" },
      issue: { number: 7 }, pullRequest: id.startsWith("L") ? { number: 24 } : null,
      isMinimized: true, minimizedReason: "resolved",
    })) } });
  }
  if (url.startsWith(`${R}/issues/7/comments`)) {
    // API は常に古い順 (昇順) で返す
    return jsonResponse(200, [
      { id: 101, node_id: "N101", html_url: "https://example.invalid/c101", user: { login: "the9ball" }, body: "first comment", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
      { id: 102, node_id: "N102", html_url: "https://example.invalid/c102", user: { login: "muse" }, body: "second comment", created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-02T00:00:00Z" },
    ]);
  }
  if (url.startsWith(`${R}/issues/12/comments`)) {
    return jsonResponse(200, [
      { id: 201, html_url: "https://example.invalid/c201", user: { login: "the9ball" }, body: "x".repeat(5000), created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
    ]);
  }
  if (url.startsWith(`${R}/issues/14/comments`)) return jsonResponse(200, { message: "not a list" });
  if (url.startsWith(`${R}/issues/21/comments`)) {
    // 250 件を 100 件ずつ 3 ページで返す (常に古い順)
    const page = Number(new URL(url).searchParams.get("page") || "1");
    const all = Array.from({ length: 250 }, (_, i) => ({
      id: 1001 + i, html_url: `https://example.invalid/c${1001 + i}`, user: { login: "the9ball" },
      body: `comment ${i + 1}`, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    }));
    return jsonResponse(200, all.slice((page - 1) * 100, page * 100));
  }
  if (url.startsWith(`${R}/issues/24/comments`)) {
    const page = Number(new URL(url).searchParams.get("page"));
    const length = page === 48 ? 1 : 100;
    return jsonResponse(200, Array.from({ length }, (_, i) => ({
      id: page * 100 + i, node_id: `L${page * 100 + i}`, body: "budgeted comment",
    })));
  }
  if (url.startsWith(`${R}/issues/25/comments`)) {
    return jsonResponse(200, [{ id: 201, node_id: "PARTIAL", body: "retained comment" }]);
  }
  if (url.startsWith(`${R}/issues/23/comments`)) {
    // 常に満ページ (100 件) を返す: 上限 100 ページに達したらエラーになることの検証用
    const page = Number(new URL(url).searchParams.get("page") || "1");
    const items = Array.from({ length: 100 }, (_, i) => ({
      id: (page - 1) * 100 + i + 1, html_url: `https://example.invalid/m${(page - 1) * 100 + i + 1}`, user: { login: "the9ball" },
      body: `flood ${i + 1}`, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    }));
    return jsonResponse(200, items);
  }
  if (url.startsWith(`${R}/issues/`)) return jsonResponse(404, { message: "Not Found" });
  if (url === `${R}/commits/${SHA_HEAD}/check-runs?per_page=100`) {
    return jsonResponse(200, {
      total_count: 2,
      check_runs: [
        { name: "ci", status: "completed", conclusion: "success" },
        { name: "lint", status: "in_progress", conclusion: null },
      ],
    });
  }
  if (url === `${R}/commits/${SHA_OTHER}/check-runs?per_page=100`) return jsonResponse(200, { total_count: 0 });
  if (url === `${R}/commits/${SHA_THIRD}/check-runs?per_page=100`) return jsonResponse(200, { total_count: 0, check_runs: [] });
  if (url === `${R}/commits/${SHA_MANY}/check-runs?per_page=100`) {
    return jsonResponse(200, {
      total_count: 150,
      check_runs: [
        { name: "ci", status: "completed", conclusion: "success" },
        { name: "lint", status: "completed", conclusion: "failure" },
      ],
    });
  }
  if (url === `${R}/commits/${SHA_NOTOTAL}/check-runs?per_page=100`) return jsonResponse(200, { check_runs: [] });
  if (url === `${R}/commits/${SHA_MANY}/status?per_page=100`) {
    return jsonResponse(200, { state: "pending", sha: SHA_MANY, total_count: 0, statuses: [] });
  }
  if (url === `${R}/commits/${SHA_HEAD}/status?per_page=100`) {
    return jsonResponse(200, { state: "success", sha: SHA_HEAD, total_count: 1, statuses: [{ context: "ci/tests", state: "success" }] });
  }
  if (url === `${R}/commits/${SHA_THIRD}/status?per_page=100`) {
    return jsonResponse(200, { state: "success", sha: SHA_OTHER, total_count: 0, statuses: [] });
  }
  if (url === `${R}/commits/${SHA_STATUS_MANY}/check-runs?per_page=100`) return jsonResponse(200, { total_count: 0, check_runs: [] });
  if (url === `${R}/commits/${SHA_STATUS_MANY}/status?per_page=100`) {
    return jsonResponse(200, { state: "pending", sha: SHA_STATUS_MANY, total_count: 150, statuses: [{ context: "ci/tests", state: "success" }] });
  }
  if (url === `${R}/commits/${SHA_STATUS_NOTOTAL}/check-runs?per_page=100`) return jsonResponse(200, { total_count: 0, check_runs: [] });
  if (url === `${R}/commits/${SHA_STATUS_NOTOTAL}/status?per_page=100`) {
    return jsonResponse(200, { state: "success", sha: SHA_STATUS_NOTOTAL, statuses: [] });
  }
  if (url.startsWith(`${R}/contents/docs/hello.txt`)) {
    return jsonResponse(200, { type: "file", encoding: "base64", content: b64("hello world\n"), size: 12, sha: gitBlobSha("hello world\n"), name: "hello.txt", path: "docs/hello.txt" });
  }
  if (url.startsWith(`${R}/contents/big.bin`)) {
    return jsonResponse(200, { type: "file", encoding: "base64", content: "", size: 300000, sha: SHA_FILE, name: "big.bin", path: "big.bin" });
  }
  if (url.startsWith(`${R}/contents/bin.dat`)) {
    const raw = Buffer.from([0x41, 0x00, 0x42]).toString("base64");
    return jsonResponse(200, { type: "file", encoding: "base64", content: raw, size: 3, sha: gitBlobSha(Buffer.from([0x41, 0x00, 0x42])), name: "bin.dat", path: "bin.dat" });
  }
  if (url.startsWith(`${R}/contents/docs`) && !url.includes("hello")) {
    return jsonResponse(200, [
      { name: "hello.txt", path: "docs/hello.txt", type: "file" },
      { name: "sub", path: "docs/sub", type: "dir" },
    ]);
  }
  if (url.startsWith(`${R}/contents/alias.txt`)) {
    // シンボリックリンク解決後の応答: 内容はリンク先のパスで返る
    return jsonResponse(200, { type: "file", encoding: "base64", content: b64("hello world\n"), size: 12, sha: SHA_FILE, name: "hello.txt", path: "docs/hello.txt" });
  }
  if (url.startsWith(`${R}/contents/link.txt`)) {
    return jsonResponse(200, { type: "symlink", target: "docs/hello.txt", sha: SHA_FILE, name: "link.txt", path: "link.txt" });
  }
  if (url.startsWith(`${R}/contents/symlink-file.txt`)) {
    // 実際のシンボリックリンク解決応答の形: path は要求パスそのまま、
    // content / size はリンク先のもの、sha はリンク自身の blob の SHA
    return jsonResponse(200, { type: "file", encoding: "base64", content: b64("hello world\n"), size: 12, sha: gitBlobSha("docs/hello.txt"), name: "symlink-file.txt", path: "symlink-file.txt" });
  }
  if (url.startsWith(`${R}/contents/bom.txt`)) {
    const rawBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hello\n", "utf8")]);
    return jsonResponse(200, { type: "file", encoding: "base64", content: rawBytes.toString("base64"), size: rawBytes.length, sha: gitBlobSha(rawBytes), name: "bom.txt", path: "bom.txt" });
  }
  if (url.startsWith(`${R}/contents/invalid.txt`)) {
    const rawBytes = Buffer.from([0xff, 0x41, 0x82]);
    return jsonResponse(200, { type: "file", encoding: "base64", content: rawBytes.toString("base64"), size: rawBytes.length, sha: gitBlobSha(rawBytes), name: "invalid.txt", path: "invalid.txt" });
  }
  if (url.startsWith(`${R}/contents/manydir`)) {
    return jsonResponse(200, Array.from({ length: 1000 }, (_, i) => ({ name: `f${i}.txt`, path: `manydir/f${i}.txt`, type: "file" })));
  }
  if (url.startsWith(`${R}/contents/`)) return jsonResponse(404, { message: "Not Found" });
  const refMatch = url.match(/^https:\/\/api\.github\.com\/repos\/the9ball\/\.dotfiles\/git\/ref\/heads\/(.+)$/);
  if (refMatch) {
    const branch = decodeURIComponent(refMatch[1]);
    if (branch === "main") return jsonResponse(200, { ref: "refs/heads/main", object: { sha: SHA_MAIN, type: "commit" } });
    return jsonResponse(404, { message: "Not Found" });
  }
  throw new Error(`unexpected fetch: ${method} ${url}`);
};

const auditPuts = [];
const envAudit = { ...env, AUDIT: { put: async () => { auditPuts.push(1); } } };
function resetCalls() { calls.length = 0; }

// ---- get_issue: 正常系 ----
resetCalls();
const issue = await toolGetIssue(envAudit, { repo: "the9ball/.dotfiles", number: 7 }, props);
assert.equal(issue.id, 700);
assert.equal(issue.title, "Bug report");
assert.equal(issue.body, "issue body text");
assert.equal(issue.body_sha256, sha256("issue body text"));
assert.equal(issue.state, "open");
assert.deepEqual(issue.labels, ["bug", "muse-watch"]);
assert.deepEqual(issue.assignees, ["the9ball"]);
assert.equal(issue.author, "the9ball");
assert.equal(issue.comments, 2);
console.log("get issue PASS");

// ---- get_issue: PR の番号は種別違いとして拒否する ----
await assert.rejects(
  () => toolGetIssue(env, { repo: "the9ball/.dotfiles", number: 9 }, props),
  /target is a pull request; use github_get_pull_request/
);
console.log("get issue kind mismatch PASS");

// ---- get_issue: 存在しない番号と不正な応答 ----
await assert.rejects(
  () => toolGetIssue(env, { repo: "the9ball/.dotfiles", number: 404 }, props),
  /failed: 404/
);
await assert.rejects(
  () => toolGetIssue(env, { repo: "the9ball/.dotfiles", number: 13 }, props),
  /did not confirm the requested issue/
);
console.log("get issue not found / malformed PASS");

// ---- get_pull_request: 正常系 ----
const pr = await toolGetPullRequest(envAudit, { repo: "the9ball/.dotfiles", number: 11 }, props);
assert.equal(pr.draft, true);
assert.equal(pr.merged, false);
assert.equal(pr.mergeable, true);
assert.equal(pr.mergeable_state, "clean");
assert.deepEqual(pr.head, { ref: "feature", sha: SHA_HEAD });
assert.deepEqual(pr.base, { ref: "main", sha: SHA_BASE });
assert.equal(pr.body_sha256, sha256("pr body"));
assert.deepEqual(pr.labels, ["enhancement"]);
console.log("get pull request PASS");

// ---- get_pull_request: Issue の番号は pulls 側で 404 ----
await assert.rejects(
  () => toolGetPullRequest(env, { repo: "the9ball/.dotfiles", number: 7 }, props),
  /failed: 404/
);
console.log("get pull request not a PR PASS");

// ---- list_issue_comments: 直近を時系列順で返し、件数上限が効く ----
resetCalls();
const list = await toolListIssueComments(envAudit, { repo: "the9ball/.dotfiles", number: 7 }, props);
assert.equal(list.count, 2);
assert.equal(list.total_count, 2);
assert.equal(list.truncated, false);
assert.equal(list.limit, 30);
assert.deepEqual(list.comments.map((c) => c.id), [101, 102]);
assert.equal(list.comments[0].body, "first comment");
assert.equal(list.comments[0].body_truncated, false);
assert.deepStrictEqual(list.comments.map(c => [c.node_id, c.isMinimized, c.minimizedReason]), [["N101", true, "resolved"], ["N102", null, null]]);
assert.deepEqual(JSON.parse(calls.find(c => c.url === "https://api.github.com/graphql").opts.body).variables.ids, ["N101", "N102"]);
assert.ok(calls[0].url.includes("per_page=100") && calls[0].url.includes("page=1"), "fetch pages through the comments in ascending order");
assert.ok(!calls[0].url.includes("direction"), "no direction parameter is sent (the endpoint ignores it)");
const limited = await toolListIssueComments(env, { repo: "the9ball/.dotfiles", number: 7, limit: 1 }, props);
assert.equal(limited.limit, 1);
assert.equal(limited.count, 1);
assert.equal(limited.total_count, 2);
assert.equal(limited.truncated, true);
assert.deepEqual(limited.comments.map((c) => c.id), [102]);
assert.deepEqual(JSON.parse(calls.filter(c => c.url === "https://api.github.com/graphql").at(-1).opts.body).variables.ids, ["N102"]);
console.log("list issue comments PASS");

// ---- list_issue_comments: 総数が limit を超えても直近を時系列順で返す (ページング回帰) ----
resetCalls();
const paged = await toolListIssueComments(env, { repo: "the9ball/.dotfiles", number: 21, limit: 30 }, props);
assert.equal(paged.total_count, 250);
assert.equal(paged.count, 30);
assert.equal(paged.truncated, true);
assert.deepEqual(paged.comments.map((c) => c.id), Array.from({ length: 30 }, (_, i) => 1221 + i));
assert.equal(calls.filter((c) => c.url.includes("/issues/21/comments")).length, 3);
console.log("list issue comments paging PASS");
// ---- list_issue_comments: 外部 subrequest 予算に達したら未完の結果を拒否する (P3-6) ----
await assert.rejects(
  () => toolListIssueComments(env, { repo: "the9ball/.dotfiles", number: 23 }, props),
  /incomplete REST pagination or request failure/
);
console.log("list issue comments max pages PASS");

// ---- REST first, then enrich only returned nodes up to the remaining budget ----
resetCalls();
const budgeted = await toolListIssueComments(env, { repo: "the9ball/.dotfiles", number: 24, limit: 100 });
assert.equal(budgeted.total_count, 4701);
assert.equal(budgeted.comments.length, 100);
assert.equal(calls.filter(c => c.url.includes("/issues/24/comments")).length, 48);
const enrichmentCalls = calls.filter(c => c.url === "https://api.github.com/graphql");
assert.equal(enrichmentCalls.length, 1);
assert.deepEqual(JSON.parse(enrichmentCalls[0].opts.body).variables.ids, budgeted.comments.slice(0, 20).map(c => c.node_id));
assert.ok(budgeted.comments.slice(0, 20).every(c => c.isMinimized === true));
assert.ok(budgeted.comments.slice(20).every(c => c.isMinimized === null && c.minimizedReason === null));
const partialRead = await toolListIssueComments(env, { repo: "the9ball/.dotfiles", number: 25 });
assert.equal(partialRead.comments[0].body, "retained comment");
assert.equal(partialRead.comments[0].node_id, "PARTIAL");
assert.equal(partialRead.comments[0].isMinimized, null);
console.log("list issue comments partial/budget enrichment PASS");

// ---- list_issue_comments: 長い本文は切り詰めて示す ----
const longList = await toolListIssueComments(env, { repo: "the9ball/.dotfiles", number: 12 }, props);
assert.equal(longList.comments[0].body.length, 4000);
assert.equal(longList.comments[0].body_truncated, true);
assert.deepStrictEqual([longList.comments[0].node_id, longList.comments[0].isMinimized, longList.comments[0].minimizedReason], [null, null, null]);
console.log("list issue comments truncation PASS");

// ---- list_issue_comments: limit の検証と、配列でない応答 ----
await assert.rejects(() => toolListIssueComments(env, { repo: "the9ball/.dotfiles", number: 7, limit: 0 }, props), /limit must be/);
await assert.rejects(() => toolListIssueComments(env, { repo: "the9ball/.dotfiles", number: 7, limit: 101 }, props), /limit must be/);
await assert.rejects(() => toolListIssueComments(env, { repo: "the9ball/.dotfiles", number: 7, limit: 1.5 }, props), /limit must be/);
await assert.rejects(() => toolListIssueComments(env, { repo: "the9ball/.dotfiles", number: 14 }, props), /was not a list/);
console.log("list issue comments validation PASS");

// ---- get_pull_request_checks: 正常系 ----
const checks = await toolGetPullRequestChecks(envAudit, { repo: "the9ball/.dotfiles", number: 11 }, props);
assert.equal(checks.head_sha, SHA_HEAD);
assert.equal(checks.state, "success");
assert.deepEqual(checks.check_runs, [
  { name: "ci", status: "completed", conclusion: "success" },
  { name: "lint", status: "in_progress", conclusion: null },
]);
assert.deepEqual(checks.statuses, [{ context: "ci/tests", state: "success" }]);
assert.equal(checks.check_runs_total_count, 2);
assert.equal(checks.check_runs_truncated, false);
assert.equal(checks.statuses_total_count, 1);
assert.equal(checks.statuses_truncated, false);
console.log("get pull request checks PASS");

// ---- get_pull_request_checks: 100 件超は切り詰めを明示する ----
const manyChecks = await toolGetPullRequestChecks(env, { repo: "the9ball/.dotfiles", number: 17 }, props);
assert.equal(manyChecks.check_runs.length, 2);
assert.equal(manyChecks.check_runs_total_count, 150);
assert.equal(manyChecks.check_runs_truncated, true);
console.log("get pull request checks truncation PASS");

// ---- get_pull_request_checks: statuses の切り詰めも明示する ----
const manyStatuses = await toolGetPullRequestChecks(env, { repo: "the9ball/.dotfiles", number: 19 }, props);
assert.equal(manyStatuses.statuses.length, 1);
assert.equal(manyStatuses.statuses_total_count, 150);
assert.equal(manyStatuses.statuses_truncated, true);
console.log("get pull request checks statuses truncation PASS");

// ---- get_pull_request_checks: statuses の total_count が確認できない応答は拒否する ----
await assert.rejects(
  () => toolGetPullRequestChecks(env, { repo: "the9ball/.dotfiles", number: 20 }, props),
  /did not confirm the total number of statuses/
);
console.log("get pull request checks statuses total count PASS");

// ---- get_pull_request_checks: total_count が確認できない応答は拒否する ----
await assert.rejects(
  () => toolGetPullRequestChecks(env, { repo: "the9ball/.dotfiles", number: 18 }, props),
  /did not confirm the total number of check runs/
);
console.log("get pull request checks total count PASS");

// ---- get_pull_request_checks: 不正な応答は拒否する ----
await assert.rejects(
  () => toolGetPullRequestChecks(env, { repo: "the9ball/.dotfiles", number: 15 }, props),
  /did not include a check run list/
);
await assert.rejects(
  () => toolGetPullRequestChecks(env, { repo: "the9ball/.dotfiles", number: 16 }, props),
  /did not confirm the requested commit/
);
await assert.rejects(
  () => toolGetPullRequestChecks(env, { repo: "the9ball/.dotfiles", number: 7 }, props),
  /failed: 404/
);
console.log("get pull request checks malformed PASS");
// ---- get_pull_request_checks: PR 番号が一致しない応答は拒否する (P3-6) ----
await assert.rejects(
  () => toolGetPullRequestChecks(env, { repo: "the9ball/.dotfiles", number: 22 }, props),
  /did not confirm the pull request/
);
console.log("get pull request checks number mismatch PASS");

// ---- get_file_contents: 正常系 (ref 指定つき) ----
resetCalls();
const file = await toolGetFileContents(envAudit, { repo: "the9ball/.dotfiles", path: "docs/hello.txt", ref: "feature" }, props);
assert.equal(file.type, "file");
assert.equal(file.content, "hello world\n");
assert.equal(file.size, 12);
assert.equal(file.ref, "feature");
assert.ok(calls[0].url.includes("ref=feature"), "ref is passed to the contents API");
const fileDefaultRef = await toolGetFileContents(env, { repo: "the9ball/.dotfiles", path: "docs/hello.txt" }, props);
assert.equal(fileDefaultRef.ref, null);
assert.equal(fileDefaultRef.content, "hello world\n");
console.log("get file contents PASS");

// ---- get_file_contents: 上限超過とバイナリは内容を返さない ----
const big = await toolGetFileContents(env, { repo: "the9ball/.dotfiles", path: "big.bin" }, props);
assert.equal(big.content, null);
assert.match(big.content_omitted_reason, /exceeds the 262144-byte limit/);
assert.equal(big.size, 300000);
const bin = await toolGetFileContents(env, { repo: "the9ball/.dotfiles", path: "bin.dat" }, props);
assert.equal(bin.content, null);
assert.equal(bin.binary, true);
assert.match(bin.content_omitted_reason, /binary/);
console.log("get file contents size / binary PASS");

// ---- get_file_contents: ディレクトリとシンボリックリンク ----
const dir = await toolGetFileContents(env, { repo: "the9ball/.dotfiles", path: "docs" }, props);
assert.equal(dir.type, "dir");
assert.deepEqual(dir.entries, [
  { name: "hello.txt", path: "docs/hello.txt", type: "file" },
  { name: "sub", path: "docs/sub", type: "dir" },
]);
assert.equal(dir.entries_truncated, false);
const manyDir = await toolGetFileContents(env, { repo: "the9ball/.dotfiles", path: "manydir" }, props);
assert.equal(manyDir.type, "dir");
assert.equal(manyDir.entries.length, 1000);
assert.equal(manyDir.entries_truncated, true);
console.log("get file contents dir truncated PASS");
const link = await toolGetFileContents(env, { repo: "the9ball/.dotfiles", path: "link.txt" }, props);
assert.equal(link.type, "symlink");
assert.equal(link.target, "docs/hello.txt");
console.log("get file contents dir / symlink PASS");

// ---- get_file_contents: 応答パスが要求パスと違う場合は内容を返さない ----
const alias = await toolGetFileContents(env, { repo: "the9ball/.dotfiles", path: "alias.txt" }, props);
assert.equal(alias.type, "file");
assert.equal(alias.content, null);
assert.equal(alias.resolved_path, "docs/hello.txt");
assert.match(alias.content_omitted_reason, /resolved the requested path/);
console.log("get file contents resolved path PASS");
// ---- get_file_contents: path が要求パスと同じシンボリックリンク解決形でも内容を返さない (P2-1) ----
const symlinkFile = await toolGetFileContents(env, { repo: "the9ball/.dotfiles", path: "symlink-file.txt" }, props);
assert.equal(symlinkFile.type, "file");
assert.equal(symlinkFile.content, null);
assert.match(symlinkFile.content_omitted_reason, /blob SHA-1 does not match/);
console.log("get file contents symlink blob sha PASS");

// ---- get_file_contents: BOM は保持し、UTF-8 でない内容は理由を付けて省く (P3-1) ----
const bomFile = await toolGetFileContents(env, { repo: "the9ball/.dotfiles", path: "bom.txt" }, props);
assert.equal(bomFile.content, "\uFEFFhello\n");
const invalidFile = await toolGetFileContents(env, { repo: "the9ball/.dotfiles", path: "invalid.txt" }, props);
assert.equal(invalidFile.content, null);
assert.match(invalidFile.content_omitted_reason, /not valid UTF-8/);
console.log("get file contents text decoding PASS");

// ---- get_file_contents: 存在しないパスと不正なパス ----
await assert.rejects(
  () => toolGetFileContents(env, { repo: "the9ball/.dotfiles", path: "nope.txt" }, props),
  /failed: 404/
);
await assert.rejects(() => toolGetFileContents(env, { repo: "the9ball/.dotfiles", path: "../secret" }, props), /repository-relative path/);
await assert.rejects(() => toolGetFileContents(env, { repo: "the9ball/.dotfiles", path: "/abs/path" }, props), /repository-relative path/);
await assert.rejects(() => toolGetFileContents(env, { repo: "the9ball/.dotfiles", path: "" }, props), /repository-relative path/);
await assert.rejects(() => toolGetFileContents(env, { repo: "the9ball/.dotfiles", path: "docs/hello.txt", ref: "bad ref" }, props), /ref must be/);
console.log("get file contents validation PASS");

// ---- get_branch: 正常系と存在しないブランチ ----
const branch = await toolGetBranch(envAudit, { repo: "the9ball/.dotfiles", branch: "main" }, props);
assert.equal(branch.oid, SHA_MAIN);
await assert.rejects(
  () => toolGetBranch(env, { repo: "the9ball/.dotfiles", branch: "missing" }, props),
  /branch not found: missing/
);
await assert.rejects(
  () => toolGetBranch(env, { repo: "the9ball/.dotfiles", branch: "refs/heads/main" }, props),
  /branch must be/
);
console.log("get branch PASS");

// ---- installation: 全ツールで対象外リポジトリを拒否する ----
await assert.rejects(() => toolGetIssue(env, { repo: "the9ball/sandbox", number: 7 }, props), /installation/);
await assert.rejects(() => toolGetPullRequest(env, { repo: "the9ball/sandbox", number: 11 }, props), /installation/);
await assert.rejects(() => toolListIssueComments(env, { repo: "the9ball/sandbox", number: 7 }, props), /installation/);
await assert.rejects(() => toolGetPullRequestChecks(env, { repo: "the9ball/sandbox", number: 11 }, props), /installation/);
await assert.rejects(() => toolGetFileContents(env, { repo: "the9ball/sandbox", path: "docs/hello.txt" }, props), /installation/);
await assert.rejects(() => toolGetBranch(env, { repo: "the9ball/sandbox", branch: "main" }, props), /installation/);
console.log("read tools installation PASS");

// ---- 読み取り専用であること: 認証以外は GET と固定 query のみ で、監査ログも書かない ----
assert.ok(allCalls.length > 0);
for (const c of allCalls) {
  if (c.url.includes("/access_tokens")) continue;
  if (c.url === "https://api.github.com/graphql") {
    assert.equal(c.method, "POST");
    assert.match(JSON.parse(c.opts.body).query, /^query\(\$ids: \[ID!\]!\) \{ nodes/);
    continue;
  }
  assert.equal(c.method, "GET", `other read tools must only GET: ${c.url}`);
}
assert.equal(auditPuts.length, 0);
console.log("read tools are read-only (GET and fixed query only, no audit) PASS");

// ---- handleMcp の分岐: 読み取りツールが実際に届く ----
resetCalls();
const mcpReq = (msg) => ({ json: async () => msg });
const routed = await handleMcp(env, mcpReq({
  jsonrpc: "2.0", id: 1, method: "tools/call",
  params: { name: "github_get_branch", arguments: { repo: "the9ball/.dotfiles", branch: "main" } },
}), props);
assert.equal(routed.result.isError, undefined);
assert.equal(JSON.parse(routed.result.content[0].text).oid, SHA_MAIN);
const routedIssue = await handleMcp(env, mcpReq({
  jsonrpc: "2.0", id: 2, method: "tools/call",
  params: { name: "github_get_issue", arguments: { repo: "the9ball/.dotfiles", number: 7 } },
}), props);
assert.equal(routedIssue.result.isError, undefined);
assert.equal(JSON.parse(routedIssue.result.content[0].text).number, 7);
console.log("handleMcp route PASS");

// ---- 読み取り専用であること (再確認): ルーティング経由も含め全読み取り呼び出しが GET と固定 query のみ ----
for (const c of allCalls) {
  if (c.url.includes("/access_tokens")) continue;
  if (c.url === "https://api.github.com/graphql") {
    assert.equal(c.method, "POST");
    assert.match(JSON.parse(c.opts.body).query, /^query\(\$ids: \[ID!\]!\) \{ nodes/);
    continue;
  }
  assert.equal(c.method, "GET", `other read tools must only GET: ${c.url}`);
}
assert.equal(auditPuts.length, 0);
console.log("read tools are read-only (all calls, GET and fixed query only) PASS");

console.log("read-tools test PASS (all)");
