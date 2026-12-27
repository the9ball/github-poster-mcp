import { generateKeyPairSync, createHash } from "node:crypto";
import assert from "node:assert";

// src/index.js からツール実装を取り出す (export していないため該当範囲を評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("const DECLARATION_PROPERTIES");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ toolUpdateIssueBody, toolUpdatePullRequestBody, toolSetPullRequestDraft, toolCloseIssue, buildFooter, extractDeclarationFooter, sha256Hex });";
const { toolUpdateIssueBody, toolUpdatePullRequestBody, toolSetPullRequestDraft, toolCloseIssue, buildFooter, extractDeclarationFooter, sha256Hex } =
  eval(code);

const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");

// ---- テスト用 env と fetch スタブ (対象の状態を保持する) ----
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  ALLOWED_REPOS: "the9ball/.dotfiles,the9ball/github-poster-mcp",
  GITHUB_APP_ID: "6405395",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
  GITHUB_INSTALLATION_ID: "12345",
  AGENT_NAME: "muse",
};

const DECL = { task_id: "TASK-1", implemented_by: "Muse", involved_ais: ["Muse", "Dot"] };
const FOOTER = buildFooter(DECL);

const store = {
  issue42: { id: 111, number: 42, title: "old title", body: "hello\n" + FOOTER, html_url: "https://github.com/the9ball/.dotfiles/issues/42", user: { login: "the9ball-muse-agent[bot]" }, state: "open" },
  pr7issue: { id: 222, number: 7, title: "pr title", body: "pr body\n" + FOOTER, html_url: "https://github.com/the9ball/.dotfiles/pull/7", user: { login: "the9ball-muse-agent[bot]" }, state: "open", pull_request: { url: "https://api.github.com/repos/the9ball/.dotfiles/pulls/7" } },
  pr7: { id: 222, number: 7, node_id: "PR_kwDO_test", draft: true, html_url: "https://github.com/the9ball/.dotfiles/pull/7" },
  issue55: { id: 333, number: 55, title: "to close", body: "b", html_url: "https://github.com/the9ball/.dotfiles/issues/55", user: { login: "the9ball-muse-agent[bot]" }, state: "open" },
  issue99: { id: 444, number: 99, title: "closed", body: "b", html_url: "https://github.com/the9ball/.dotfiles/issues/99", user: { login: "the9ball-muse-agent[bot]" }, state: "closed", state_reason: "completed" },
};

const calls = [];
function jsonResponse(status, obj) {
  return { ok: status >= 200 && status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}
globalThis.fetch = async (url, opts = {}) => {
  const method = opts.method || "GET";
  calls.push({ url, opts, method });
  if (url.includes("/access_tokens")) {
    return jsonResponse(201, { token: "test-token", expires_at: new Date(Date.now() + 3600e3).toISOString() });
  }
  if (url === "https://api.github.com/graphql") {
    const { query } = JSON.parse(opts.body);
    if (query.includes("markPullRequestReadyForReview")) {
      store.pr7.draft = false;
      return jsonResponse(200, { data: { markPullRequestReadyForReview: { pullRequest: { number: 7, isDraft: false, url: store.pr7.html_url } } } });
    }
    if (query.includes("convertPullRequestToDraft")) {
      store.pr7.draft = true;
      return jsonResponse(200, { data: { convertPullRequestToDraft: { pullRequest: { number: 7, isDraft: true, url: store.pr7.html_url } } } });
    }
    throw new Error(`unexpected graphql query: ${query}`);
  }
  const issueMatch = url.match(/\/repos\/the9ball\/\.dotfiles\/issues\/(\d+)$/);
  if (issueMatch) {
    const key = { 42: "issue42", 7: "pr7issue", 55: "issue55", 99: "issue99" }[issueMatch[1]];
    if (!key) throw new Error(`unexpected issue number: ${issueMatch[1]}`);
    if (method === "GET") return jsonResponse(200, { ...store[key] });
    if (method === "PATCH") {
      Object.assign(store[key], JSON.parse(opts.body));
      return jsonResponse(200, { ...store[key] });
    }
  }
  if (url.endsWith("/repos/the9ball/.dotfiles/pulls/7") && method === "GET") {
    return jsonResponse(200, { ...store.pr7 });
  }
  throw new Error(`unexpected fetch: ${method} ${url}`);
};
const patchCalls = () => calls.filter((c) => c.method === "PATCH");
const graphqlCalls = () => calls.filter((c) => c.url === "https://api.github.com/graphql");

// ---- sha256Hex / フッター抽出 ----
assert.equal(await sha256Hex("hello"), sha256("hello"));
assert.equal(await sha256Hex(""), sha256(""));
assert.equal(
  extractDeclarationFooter("hello\n" + FOOTER),
  "---\n\n<!-- github-poster-mcp:footer -->\ntask_id: TASK-1\nImplemented by: Muse\nInvolved AIs: Muse, Dot"
);
assert.equal(extractDeclarationFooter("no footer here"), null);
console.log("hash and footer extraction PASS");

// ---- 本文更新: 正常系 (フッター保持) ----
calls.length = 0;
const newBody = "updated body\n" + FOOTER;
const updated = await toolUpdateIssueBody(env, {
  repo: "the9ball/.dotfiles", number: 42, body: newBody,
  expected_body_sha256: sha256(store.issue42.body),
});
assert.equal(updated.number, 42);
assert.equal(updated.body_sha256, sha256(newBody));
assert.deepEqual(updated.updated_fields, ["body"]);
assert.equal(store.issue42.body, newBody);
assert.equal(patchCalls().length, 1);
console.log("update issue body PASS");

// ---- 本文更新: 照合不一致は拒否 (PATCH しない) ----
calls.length = 0;
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, body: "x", expected_body_sha256: sha256("stale body") }),
  /body hash mismatch/
);
assert.equal(patchCalls().length, 0);
console.log("update body hash mismatch PASS");

// ---- 本文更新: フッター欠落・改変は拒否 ----
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, body: "no footer", expected_body_sha256: sha256(store.issue42.body) }),
  /declaration footer/
);
const alteredFooter = newBody.replace("task_id: TASK-1", "task_id: TASK-2");
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, body: alteredFooter, expected_body_sha256: sha256(store.issue42.body) }),
  /declaration footer/
);
assert.equal(patchCalls().length, 0);
console.log("update body footer protection PASS");

// ---- タイトル更新: 照合つき ----
calls.length = 0;
const titled = await toolUpdateIssueBody(env, {
  repo: "the9ball/.dotfiles", number: 42, title: "new title",
  expected_title_sha256: sha256("old title"),
});
assert.equal(titled.title, "new title");
assert.deepEqual(titled.updated_fields, ["title"]);
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, title: "t2", expected_title_sha256: sha256("old title") }),
  /title hash mismatch/
);
// 照合値そのものが欠けたら拒否
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, body: "x" }),
  /expected_body_sha256/
);
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42 }),
  /at least one of title or body/
);
console.log("update title PASS");

// ---- 対象種別の取り違えは拒否 ----
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 7, body: "x", expected_body_sha256: sha256(store.pr7issue.body) }),
  /pull request/
);
await assert.rejects(
  () => toolUpdatePullRequestBody(env, { repo: "the9ball/.dotfiles", number: 42, body: "x", expected_body_sha256: sha256(store.issue42.body) }),
  /issue/
);
// PR 本文の更新は PR 用ツールで成立する
const prUpdated = await toolUpdatePullRequestBody(env, {
  repo: "the9ball/.dotfiles", number: 7, body: "pr new body\n" + FOOTER,
  expected_body_sha256: sha256(store.pr7issue.body),
});
assert.equal(prUpdated.number, 7);
console.log("update body kind check PASS");

// ---- allowlist 外は拒否 ----
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/sandbox", number: 1, body: "x", expected_body_sha256: sha256("") }),
  /allowlist/
);
console.log("update body allowlist PASS");

// ---- Ready / Draft 切り替え ----
calls.length = 0;
const readied = await toolSetPullRequestDraft(env, { repo: "the9ball/.dotfiles", number: 7, draft: false });
assert.equal(readied.changed, true);
assert.equal(readied.draft, false);
assert.equal(graphqlCalls().length, 1);
// 既に Ready なら何もしない
const readiedAgain = await toolSetPullRequestDraft(env, { repo: "the9ball/.dotfiles", number: 7, draft: false });
assert.equal(readiedAgain.changed, false);
assert.equal(graphqlCalls().length, 1);
// Draft へ戻す
const drafted = await toolSetPullRequestDraft(env, { repo: "the9ball/.dotfiles", number: 7, draft: true });
assert.equal(drafted.changed, true);
assert.equal(drafted.draft, true);
await assert.rejects(
  () => toolSetPullRequestDraft(env, { repo: "the9ball/.dotfiles", number: 7, draft: "yes" }),
  /draft must be a boolean/
);
console.log("set pull request draft PASS");

// ---- Issue クローズ ----
calls.length = 0;
const closed = await toolCloseIssue(env, { repo: "the9ball/.dotfiles", number: 55 });
assert.equal(closed.changed, true);
assert.equal(closed.state, "closed");
assert.equal(closed.state_reason, "completed");
assert.equal(JSON.parse(patchCalls()[0].opts.body).state_reason, "completed");
// 既に閉じている Issue は冪等
const closedAgain = await toolCloseIssue(env, { repo: "the9ball/.dotfiles", number: 99, state_reason: "not_planned" });
assert.equal(closedAgain.changed, false);
assert.equal(closedAgain.state_reason, "completed");
// 理由の指定 (not_planned) — 別の open な対象として 55 を開き直して確認
store.issue55.state = "open";
const closedNp = await toolCloseIssue(env, { repo: "the9ball/.dotfiles", number: 55, state_reason: "not_planned" });
assert.equal(closedNp.state_reason, "not_planned");
await assert.rejects(
  () => toolCloseIssue(env, { repo: "the9ball/.dotfiles", number: 55, state_reason: "duplicate" }),
  /state_reason/
);
// PR はこのツールでは閉じない
await assert.rejects(
  () => toolCloseIssue(env, { repo: "the9ball/.dotfiles", number: 7 }),
  /pull request/
);
console.log("close issue PASS");

console.log("write-tools test PASS (all)");
