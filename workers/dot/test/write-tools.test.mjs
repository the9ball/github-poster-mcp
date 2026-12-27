import { generateKeyPairSync, createHash } from "node:crypto";
import assert from "node:assert";

// src/index.js からツール実装を取り出す (export していないため該当範囲を評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("const McpApiHandler");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ toolUpdateIssueBody, toolUpdatePullRequestBody, toolSetPullRequestDraft, toolCloseIssue, extractDeclarationFooter, sha256Hex, FOOTER_MARKER });";
const { toolUpdateIssueBody, toolUpdatePullRequestBody, toolSetPullRequestDraft, toolCloseIssue, extractDeclarationFooter, sha256Hex, FOOTER_MARKER } =
  eval(code);

const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const props = { login: "the9ball" };

// ---- テスト用 env と fetch スタブ (対象の状態を保持する) ----
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  ALLOWED_REPOS: "the9ball/.dotfiles,the9ball/github-poster-mcp",
  GITHUB_APP_ID: "6405974",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
  GITHUB_INSTALLATION_ID: "67890",
  AGENT_NAME: "dot",
};

// muse Worker の作成ツールが付与するのと同じ固定書式フッター
const FOOTER = [
  "",
  "---",
  "",
  FOOTER_MARKER,
  "task_id: TASK-1",
  "Implemented by: Muse",
  "Involved AIs: Muse, Dot",
].join("\n");

const store = {
  issue42: { id: 111, number: 42, title: "old title", body: "hello\n" + FOOTER, html_url: "https://github.com/the9ball/.dotfiles/issues/42", user: { login: "the9ball-dot-agent[bot]" }, state: "open" },
  pr7issue: { id: 222, number: 7, title: "pr title", body: "pr body\n" + FOOTER, html_url: "https://github.com/the9ball/.dotfiles/pull/7", user: { login: "the9ball-dot-agent[bot]" }, state: "open", pull_request: { url: "https://api.github.com/repos/the9ball/.dotfiles/pulls/7" } },
  pr7: { id: 222, number: 7, node_id: "PR_kwDO_test", draft: true, html_url: "https://github.com/the9ball/.dotfiles/pull/7" },
  issue55: { id: 333, number: 55, title: "to close", body: "b", html_url: "https://github.com/the9ball/.dotfiles/issues/55", user: { login: "the9ball-dot-agent[bot]" }, state: "open" },
  issue99: { id: 444, number: 99, title: "closed", body: "b", html_url: "https://github.com/the9ball/.dotfiles/issues/99", user: { login: "the9ball-dot-agent[bot]" }, state: "closed", state_reason: "completed" },
};

const calls = [];
let patchOverride = null;
let graphqlOverride = null;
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
    if (graphqlOverride) return graphqlOverride(JSON.parse(opts.body));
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
      if (patchOverride) return patchOverride(JSON.parse(opts.body));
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

// ---- sha256Hex / フッター抽出 (muse Worker と同一規則) ----
assert.equal(FOOTER_MARKER, "<!-- github-poster-mcp:footer -->");
assert.equal(await sha256Hex("hello"), sha256("hello"));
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
}, props);
assert.equal(updated.number, 42);
assert.equal(updated.body_sha256, sha256(newBody));
assert.equal(store.issue42.body, newBody);
assert.equal(patchCalls().length, 1);
console.log("update issue body PASS");

// ---- 本文更新: 照合不一致・フッター欠落は拒否 (PATCH しない) ----
calls.length = 0;
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, body: "x", expected_body_sha256: sha256("stale body") }, props),
  /body hash mismatch/
);
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, body: "no footer", expected_body_sha256: sha256(store.issue42.body) }, props),
  /declaration footer/
);
const alteredFooter = newBody.replace("task_id: TASK-1", "task_id: TASK-2");
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, body: alteredFooter, expected_body_sha256: sha256(store.issue42.body) }, props),
  /declaration footer/
);
assert.equal(patchCalls().length, 0);
console.log("update body precondition PASS");

// ---- タイトル更新と対象種別の取り違え ----
const titled = await toolUpdateIssueBody(env, {
  repo: "the9ball/.dotfiles", number: 42, title: "new title",
  expected_title_sha256: sha256("old title"),
}, props);
assert.equal(titled.title, "new title");
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 7, body: "x", expected_body_sha256: sha256(store.pr7issue.body) }, props),
  /pull request/
);
await assert.rejects(
  () => toolUpdatePullRequestBody(env, { repo: "the9ball/.dotfiles", number: 42, body: "x", expected_body_sha256: sha256(store.issue42.body) }, props),
  /issue/
);
const prUpdated = await toolUpdatePullRequestBody(env, {
  repo: "the9ball/.dotfiles", number: 7, body: "pr new body\n" + FOOTER,
  expected_body_sha256: sha256(store.pr7issue.body),
}, props);
assert.equal(prUpdated.number, 7);
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/sandbox", number: 1, body: "x", expected_body_sha256: sha256("") }, props),
  /allowlist/
);
console.log("update title and kind check PASS");

// ---- Ready / Draft 切り替え ----
calls.length = 0;
const readied = await toolSetPullRequestDraft(env, { repo: "the9ball/.dotfiles", number: 7, draft: false }, props);
assert.equal(readied.changed, true);
assert.equal(readied.draft, false);
const readiedAgain = await toolSetPullRequestDraft(env, { repo: "the9ball/.dotfiles", number: 7, draft: false }, props);
assert.equal(readiedAgain.changed, false);
assert.equal(graphqlCalls().length, 1);
const drafted = await toolSetPullRequestDraft(env, { repo: "the9ball/.dotfiles", number: 7, draft: true }, props);
assert.equal(drafted.changed, true);
assert.equal(drafted.draft, true);
console.log("set pull request draft PASS");

// ---- Issue クローズ ----
const closed = await toolCloseIssue(env, { repo: "the9ball/.dotfiles", number: 55 }, props);
assert.equal(closed.changed, true);
assert.equal(closed.state_reason, "completed");
const closedAgain = await toolCloseIssue(env, { repo: "the9ball/.dotfiles", number: 99, state_reason: "not_planned" }, props);
assert.equal(closedAgain.changed, false);
store.issue55.state = "open";
const closedNp = await toolCloseIssue(env, { repo: "the9ball/.dotfiles", number: 55, state_reason: "not_planned" }, props);
assert.equal(closedNp.state_reason, "not_planned");
await assert.rejects(
  () => toolCloseIssue(env, { repo: "the9ball/.dotfiles", number: 55, state_reason: "duplicate" }, props),
  /state_reason/
);
await assert.rejects(
  () => toolCloseIssue(env, { repo: "the9ball/.dotfiles", number: 7 }, props),
  /pull request/
);
console.log("close issue PASS");

// ---- 照合まわりの不足ケース (muse Worker のテストと水準を揃える) ----
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, title: "t2", expected_title_sha256: sha256("old title") }, props),
  /title hash mismatch/
);
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, body: "x" }, props),
  /expected_body_sha256/
);
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, title: "x" }, props),
  /expected_title_sha256/
);
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42 }, props),
  /at least one of title or body/
);
await assert.rejects(
  () => toolSetPullRequestDraft(env, { repo: "the9ball/.dotfiles", number: 7, draft: "yes" }, props),
  /draft must be a boolean/
);
console.log("update precondition coverage PASS");

// ---- フッターの後ろへの内容追加は拒否 (フッター改変として扱う) ----
calls.length = 0;
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, body: store.issue42.body + "\nextra after footer", expected_body_sha256: sha256(store.issue42.body) }, props),
  /declaration footer/
);
assert.equal(patchCalls().length, 0);
console.log("update body footer append rejection PASS");

// ---- PATCH 応答の事後確認: 確認できない応答は結果不明で、監査も書かない ----
const auditPuts = [];
const envAudit = { ...env, AUDIT: { put: async (k, v) => { auditPuts.push(k); } } };
const bodyBefore = store.issue42.body;
patchOverride = () => jsonResponse(200, {});
await assert.rejects(
  () => toolUpdateIssueBody(envAudit, { repo: "the9ball/.dotfiles", number: 42, body: "v2 body\n" + FOOTER, expected_body_sha256: sha256(bodyBefore) }, props),
  /outcome is unknown/
);
assert.equal(store.issue42.body, bodyBefore);
assert.equal(auditPuts.length, 0);
patchOverride = (payload) => jsonResponse(200, { id: 999, number: 42, title: store.issue42.title, body: payload.body, html_url: store.issue42.html_url, user: store.issue42.user, state: "open" });
await assert.rejects(
  () => toolUpdateIssueBody(envAudit, { repo: "the9ball/.dotfiles", number: 42, body: "v2 body\n" + FOOTER, expected_body_sha256: sha256(bodyBefore) }, props),
  /outcome is unknown/
);
assert.equal(auditPuts.length, 0);
patchOverride = () => jsonResponse(200, { id: 111, number: 42, title: store.issue42.title, body: "different body", html_url: store.issue42.html_url, user: store.issue42.user, state: "open" });
await assert.rejects(
  () => toolUpdateIssueBody(envAudit, { repo: "the9ball/.dotfiles", number: 42, body: "v2 body\n" + FOOTER, expected_body_sha256: sha256(bodyBefore) }, props),
  /outcome is unknown/
);
assert.equal(auditPuts.length, 0);
patchOverride = () => jsonResponse(500, { message: "boom" });
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, body: "v2 body\n" + FOOTER, expected_body_sha256: sha256(bodyBefore) }, props),
  /failed: 500.*check before retrying/
);
patchOverride = () => { throw new Error("network down"); };
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, body: "v2 body\n" + FOOTER, expected_body_sha256: sha256(bodyBefore) }, props),
  /outcome is unknown/
);
patchOverride = null;
console.log("update body response verification PASS");

// ---- クローズの事後確認と、成功時・冪等時の監査ログ ----
store.issue55.state = "open";
patchOverride = () => jsonResponse(200, {});
await assert.rejects(
  () => toolCloseIssue(envAudit, { repo: "the9ball/.dotfiles", number: 55 }, props),
  /outcome is unknown/
);
assert.equal(store.issue55.state, "open");
assert.equal(auditPuts.length, 0);
patchOverride = () => jsonResponse(200, { id: 333, number: 55, title: "to close", body: "b", html_url: store.issue55.html_url, user: store.issue55.user, state: "open", state_reason: null });
await assert.rejects(
  () => toolCloseIssue(envAudit, { repo: "the9ball/.dotfiles", number: 55 }, props),
  /outcome is unknown/
);
assert.equal(auditPuts.length, 0);
patchOverride = null;
const closedWithAudit = await toolCloseIssue(envAudit, { repo: "the9ball/.dotfiles", number: 55 }, props);
assert.equal(closedWithAudit.changed, true);
assert.equal(auditPuts.length, 1);
auditPuts.length = 0;
const closedIdem = await toolCloseIssue(envAudit, { repo: "the9ball/.dotfiles", number: 99 }, props);
assert.equal(closedIdem.changed, false);
assert.equal(auditPuts.length, 0);
console.log("close issue response verification PASS");

// ---- Ready / Draft: 結果不明系の分岐、エラー分類、冪等時の監査なし ----
// store.pr7 は draft: true。mutation が逆の状態を返したら結果不明
graphqlOverride = () => jsonResponse(200, { data: { markPullRequestReadyForReview: { pullRequest: { number: 7, isDraft: true, url: store.pr7.html_url } } } });
await assert.rejects(
  () => toolSetPullRequestDraft(env, { repo: "the9ball/.dotfiles", number: 7, draft: false }, props),
  /outcome is unknown/
);
graphqlOverride = () => jsonResponse(200, { data: null, errors: [{ message: "boom" }] });
await assert.rejects(
  () => toolSetPullRequestDraft(env, { repo: "the9ball/.dotfiles", number: 7, draft: false }, props),
  /outcome is unknown/
);
graphqlOverride = () => jsonResponse(200, {});
await assert.rejects(
  () => toolSetPullRequestDraft(env, { repo: "the9ball/.dotfiles", number: 7, draft: false }, props),
  /outcome is unknown/
);
// data キー自体がない errors は実行前の確定した失敗 (muse Worker と同一分類)
graphqlOverride = () => jsonResponse(200, { errors: [{ message: "validation failed" }] });
await assert.rejects(
  () => toolSetPullRequestDraft(env, { repo: "the9ball/.dotfiles", number: 7, draft: false }, props),
  (e) => { assert.ok(e.message.includes("validation failed")); assert.ok(!e.message.includes("outcome is unknown")); return true; }
);
graphqlOverride = null;
// 冪等 (既に Draft) では GraphQL も監査も呼ばない
auditPuts.length = 0;
calls.length = 0;
const draftIdem = await toolSetPullRequestDraft(envAudit, { repo: "the9ball/.dotfiles", number: 7, draft: true }, props);
assert.equal(draftIdem.changed, false);
assert.equal(graphqlCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("set pull request draft unknown outcomes PASS");

console.log("write-tools test PASS (all)");
