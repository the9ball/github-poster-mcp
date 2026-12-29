import { generateKeyPairSync, createHash } from "node:crypto";
import assert from "node:assert";

// src/index.js からツール実装を取り出す (export していないため該当範囲を評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("const McpApiHandler");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ toolUpdateIssueBody, toolUpdatePullRequestBody, toolSetPullRequestDraft, toolCloseIssue, extractDeclarationFooter, sha256Hex, FOOTER_MARKER, handleMcp });";
const { toolUpdateIssueBody, toolUpdatePullRequestBody, toolSetPullRequestDraft, toolCloseIssue, extractDeclarationFooter, sha256Hex, FOOTER_MARKER, handleMcp } =
  eval(code);

const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const props = { login: "the9ball" };

// ---- テスト用 env と fetch スタブ (対象の状態を保持する) ----
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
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
// 本文がフッターだけの場合の本文 (先頭からフッターが始まる形)
const FOOTER_ONLY = FOOTER.replace(/^\n/, "");
// 本文の途中でフッターの目印に触れ、末尾に本物のフッターがある本文
const MENTION_BODY = `フッターの目印 ${FOOTER_MARKER} について議論する。\nこの行は自由に変更できる。\n` + FOOTER;
// 改行が CRLF の本文 (フッターも CRLF)
const CRLF_FOOTER_BODY = ("crlf body\n" + FOOTER).replace(/\n/g, "\r\n");
// フッターの後ろに追記がある本文
const TRAILING_BODY = "trailing body\n" + FOOTER + "\n追記: 後からのメモ";
// フッターのブロックが 2 つある本文 (古いブロックの後ろに現在のブロック)
const FOOTER_TASK2 = "\n---\n\n<!-- github-poster-mcp:footer -->\ntask_id: TASK-2\nImplemented by: Dot\nInvolved AIs: Dot, Muse";
const TWO_FOOTERS_BODY = "最初の本文" + FOOTER + "\n\n後から追記された文章" + FOOTER_TASK2;
// フッター全体が引用された本文 (ほかの経路の編集で崩れた形)
const QUOTED_FOOTER_BODY = ("quoted body" + FOOTER).split("\n").map((l) => (l === "" ? ">" : "> " + l)).join("\n");

const store = {
  issue42: { id: 111, number: 42, title: "old title", body: "hello\n" + FOOTER, html_url: "https://github.com/the9ball/.dotfiles/issues/42", user: { login: "the9ball-dot-agent[bot]" }, state: "open" },
  pr7issue: { id: 222, number: 7, title: "pr title", body: "pr body\n" + FOOTER, html_url: "https://github.com/the9ball/.dotfiles/pull/7", user: { login: "the9ball-dot-agent[bot]" }, state: "open", pull_request: { url: "https://api.github.com/repos/the9ball/.dotfiles/pulls/7" } },
  pr7: { id: 222, number: 7, node_id: "PR_kwDO_test", draft: true, html_url: "https://github.com/the9ball/.dotfiles/pull/7" },
  issue55: { id: 333, number: 55, title: "to close", body: "b", html_url: "https://github.com/the9ball/.dotfiles/issues/55", user: { login: "the9ball-dot-agent[bot]" }, state: "open" },
  issue99: { id: 444, number: 99, title: "closed", body: "b", html_url: "https://github.com/the9ball/.dotfiles/issues/99", user: { login: "the9ball-dot-agent[bot]" }, state: "closed", state_reason: "completed" },
  issue63: { id: 555, number: 63, title: "footer only", body: FOOTER_ONLY, html_url: "https://github.com/the9ball/.dotfiles/issues/63", user: { login: "the9ball-dot-agent[bot]" }, state: "open" },
  issue64: { id: 666, number: 64, title: "discusses footer", body: MENTION_BODY, html_url: "https://github.com/the9ball/.dotfiles/issues/64", user: { login: "the9ball-dot-agent[bot]" }, state: "open" },
  issue65: { id: 777, number: 65, title: "crlf body", body: CRLF_FOOTER_BODY, html_url: "https://github.com/the9ball/.dotfiles/issues/65", user: { login: "the9ball-dot-agent[bot]" }, state: "open" },
  issue66: { id: 888, number: 66, title: "trailing body", body: TRAILING_BODY, html_url: "https://github.com/the9ball/.dotfiles/issues/66", user: { login: "the9ball-dot-agent[bot]" }, state: "open" },
  issue67: { id: 999, number: 67, title: "two footers", body: TWO_FOOTERS_BODY, html_url: "https://github.com/the9ball/.dotfiles/issues/67", user: { login: "the9ball-dot-agent[bot]" }, state: "open" },
  issue68: { id: 1000, number: 68, title: "quoted footer", body: QUOTED_FOOTER_BODY, html_url: "https://github.com/the9ball/.dotfiles/issues/68", user: { login: "the9ball-dot-agent[bot]" }, state: "open" },
};

const calls = [];
let patchOverride = null;
let graphqlOverride = null;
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
    const key = { 42: "issue42", 7: "pr7issue", 55: "issue55", 99: "issue99", 63: "issue63", 64: "issue64", 65: "issue65", 66: "issue66", 67: "issue67", 68: "issue68" }[issueMatch[1]];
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
  /installation/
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

// ---- フッター認識: CRLF・後ろの追記・fail-closed (P2-1) ----
// 認識はブロック単位。改行が CRLF でも、フッターの後ろに追記が
// あっても、現在の本文のフッターを認識して保護する (muse と同一規則)。
const CANONICAL_FOOTER_BLOCK = "---\n\n<!-- github-poster-mcp:footer -->\ntask_id: TASK-1\nImplemented by: Muse\nInvolved AIs: Muse, Dot";
assert.equal(extractDeclarationFooter(CRLF_FOOTER_BODY), CANONICAL_FOOTER_BLOCK);
assert.equal(extractDeclarationFooter(TRAILING_BODY), CANONICAL_FOOTER_BLOCK);
// マーカーの行があるのにブロックとして認識できない場合は fail-closed
assert.throws(
  () => extractDeclarationFooter("本文\n\n<!-- github-poster-mcp:footer -->\ntask_id: TASK-1\n壊れた行"),
  /declaration footer/
);
calls.length = 0;
// レビュー表 (1) 作成時のまま (LF): フッターを消す更新は拒否
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, body: "no footer", expected_body_sha256: sha256(store.issue42.body) }, props),
  /declaration footer/
);
// 新しい本文でフッターの後ろに追記しても、ブロックが同一なら保持とみなす
const appended = await toolUpdateIssueBody(env, {
  repo: "the9ball/.dotfiles", number: 42, body: store.issue42.body + "\nextra after footer",
  expected_body_sha256: sha256(store.issue42.body),
}, props);
assert.equal(appended.number, 42);
// レビュー表 (2) 現在の本文が CRLF: 正しい照合ハッシュでもフッターを消す更新は拒否
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 65, body: "no footer", expected_body_sha256: sha256(store.issue65.body) }, props),
  /declaration footer/
);
// CRLF の本文から、同じフッターを LF で保持する更新は成立する
const crlfKept = await toolUpdateIssueBody(env, {
  repo: "the9ball/.dotfiles", number: 65, body: "crlf body edited\n" + FOOTER,
  expected_body_sha256: sha256(store.issue65.body),
}, props);
assert.equal(crlfKept.number, 65);
// レビュー表 (3) フッターの後ろに追記がある本文: フッターを消す更新は拒否
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 66, body: "no footer", expected_body_sha256: sha256(store.issue66.body) }, props),
  /declaration footer/
);
// 追記ごと保持する更新 (追記の編集) は成立する
const trailingKept = await toolUpdateIssueBody(env, {
  repo: "the9ball/.dotfiles", number: 66,
  body: store.issue66.body.replace("後からのメモ", "編集したメモ"),
  expected_body_sha256: sha256(store.issue66.body),
}, props);
assert.equal(trailingKept.number, 66);
assert.ok(store.issue66.body.includes("編集したメモ"));
assert.equal(patchCalls().length, 3);
console.log("footer recognition crlf and trailing PASS");

// ---- PATCH 応答の事後確認: 確認できない応答は結果不明で、監査も書かない ----
const auditPuts = [];
const auditValues = [];
const envAudit = { ...env, AUDIT: { put: async (k, v) => { auditPuts.push(k); auditValues.push(v); } } };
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

// ---- 監査ログの内容: 本文が混入せず、ログイン名を含むメタデータだけ (P3-2) ----
auditValues.length = 0;
const auditLogLines = [];
const origConsoleLog = console.log;
console.log = (...a) => { auditLogLines.push(a.join(" ")); };
let auditContentResult;
try {
  auditContentResult = await toolUpdateIssueBody(envAudit, {
    repo: "the9ball/.dotfiles", number: 42, body: "AUDIT-CONTENT-PROBE body text\n" + FOOTER,
    expected_body_sha256: sha256(store.issue42.body),
  }, props);
} finally {
  console.log = origConsoleLog;
}
assert.equal(auditContentResult.number, 42);
assert.equal(auditValues.length, 1);
const auditEntry = JSON.parse(auditValues[0]);
assert.equal(auditEntry.agent, "dot");
assert.equal(auditEntry.tool, "github_update_issue_body");
assert.equal(auditEntry.repo, "the9ball/.dotfiles");
assert.equal(auditEntry.number, 42);
assert.deepEqual(auditEntry.updated_fields, ["body"]);
// dot では OAuth のログイン名が監査に記録される
assert.equal(auditEntry.oauth_login, "the9ball");
assert.ok(!auditValues[0].includes("AUDIT-CONTENT-PROBE"));
// console 側の監査ログにも本文は出ない
const auditConsoleEntries = auditLogLines.filter((l) => l.includes('"audit"'));
assert.equal(auditConsoleEntries.length, 1);
assert.ok(!auditConsoleEntries[0].includes("AUDIT-CONTENT-PROBE"));
// クローズの監査にもログイン名が入り、対象の本文は入らない
store.issue55.state = "open";
store.issue55.body = "AUDIT-CONTENT-PROBE close body";
auditValues.length = 0;
const closedAuditContent = await toolCloseIssue(envAudit, { repo: "the9ball/.dotfiles", number: 55 }, props);
assert.equal(closedAuditContent.changed, true);
assert.equal(auditValues.length, 1);
const closeAuditEntry = JSON.parse(auditValues[0]);
assert.equal(closeAuditEntry.tool, "github_close_issue");
assert.equal(closeAuditEntry.oauth_login, "the9ball");
assert.ok(!auditValues[0].includes("AUDIT-CONTENT-PROBE"));
console.log("audit log content PASS");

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
// 対象と違う番号の PR が返ったら、状態が合っていても結果不明 (r3 P3-2)
graphqlOverride = () => jsonResponse(200, { data: { markPullRequestReadyForReview: { pullRequest: { number: 8, isDraft: false, url: store.pr7.html_url } } } });
await assert.rejects(
  () => toolSetPullRequestDraft(env, { repo: "the9ball/.dotfiles", number: 7, draft: false }, props),
  /outcome is unknown/
);
// Draft へ戻す方向でも同様
store.pr7.draft = false;
graphqlOverride = () => jsonResponse(200, { data: { convertPullRequestToDraft: { pullRequest: { number: 8, isDraft: true, url: store.pr7.html_url } } } });
await assert.rejects(
  () => toolSetPullRequestDraft(env, { repo: "the9ball/.dotfiles", number: 7, draft: true }, props),
  /outcome is unknown/
);
store.pr7.draft = true;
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

// ---- フッター認識の範囲 (P3-1 / P3-2、認識規則は P2-1 で改訂) ----
// 本文の途中でマーカーに触れているだけではフッターとはみなさない
assert.equal(
  extractDeclarationFooter(`1行目\n目印 ${FOOTER_MARKER} の説明\n3行目\n4行目\n5行目\n6行目\n7行目`),
  null
);
// 末尾に本物のフッターがある本文では、途中のマーカー言及に影響されない
assert.equal(
  extractDeclarationFooter(MENTION_BODY),
  "---\n\n<!-- github-poster-mcp:footer -->\ntask_id: TASK-1\nImplemented by: Muse\nInvolved AIs: Muse, Dot"
);
// 本文がフッターだけの場合も、区切り線を含むブロック全体を認識する
assert.equal(extractDeclarationFooter(FOOTER_ONLY), FOOTER_ONLY);
// 途中の言及より後ろの文章は自由に変更できる (末尾フッターは保持)
const mentionUpdated = await toolUpdateIssueBody(env, {
  repo: "the9ball/.dotfiles", number: 64,
  body: MENTION_BODY.replace("この行は自由に変更できる。", "この行を変更した。"),
  expected_body_sha256: sha256(store.issue64.body),
}, props);
assert.equal(mentionUpdated.number, 64);
assert.ok(store.issue64.body.includes("この行を変更した。"));
// フッターだけの本文から区切り線だけを消す更新は拒否する
await assert.rejects(
  () => toolUpdateIssueBody(env, {
    repo: "the9ball/.dotfiles", number: 63,
    body: FOOTER_ONLY.replace(/^---\n/, ""),
    expected_body_sha256: sha256(store.issue63.body),
  }, props),
  /declaration footer/
);
// フッターだけの本文をそのまま保持する更新は成立する
const footerOnlyKept = await toolUpdateIssueBody(env, {
  repo: "the9ball/.dotfiles", number: 63, body: FOOTER_ONLY,
  expected_body_sha256: sha256(store.issue63.body),
}, props);
assert.equal(footerOnlyKept.number, 63);
console.log("footer recognition strictness PASS");

// ---- 目印行の字下げ・引用と、最後のブロックの選択 (r3 P3-1 / P3-4、muse と同一規則) ----
// 目印の行に字下げや引用が付くとブロックとしては認識できないが、
// fail-closed の判定では前後の空白と引用記号を除いて見るため、
// 保護が黙って外れず拒否になる。
assert.throws(
  () => extractDeclarationFooter("本文\n\n  <!-- github-poster-mcp:footer -->\ntask_id: TASK-1\n壊れた行"),
  /declaration footer/
);
assert.throws(
  () => extractDeclarationFooter("本文\n\n> <!-- github-poster-mcp:footer -->\ntask_id: TASK-1\n壊れた行"),
  /declaration footer/
);
assert.throws(() => extractDeclarationFooter(QUOTED_FOOTER_BODY), /declaration footer/);
// 引用の中で目印に触れているだけの行は、行の一部なので対象外
assert.equal(
  extractDeclarationFooter("> 目印 <!-- github-poster-mcp:footer --> の説明\nあ\nい\nう\nえ\nお\nか"),
  null
);
// 現在の本文が引用されたフッターを持つ Issue は、正しい照合ハッシュ
// でも更新を拒否する (PATCH しない)
calls.length = 0;
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 68, body: "new body\n" + FOOTER, expected_body_sha256: sha256(store.issue68.body) }, props),
  /declaration footer/
);
assert.equal(patchCalls().length, 0);
// ブロックが 2 つある本文では、最後に現れるブロックが保護対象。
// 最初のブロックを選ぶ実装では、次の 2 件はどちらも逆の結果になる。
assert.equal(
  extractDeclarationFooter(TWO_FOOTERS_BODY),
  "---\n\n<!-- github-poster-mcp:footer -->\ntask_id: TASK-2\nImplemented by: Dot\nInvolved AIs: Dot, Muse"
);
// 最後のブロックを消して最初のブロックだけ残す更新は拒否
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 67, body: "最初の本文" + FOOTER, expected_body_sha256: sha256(store.issue67.body) }, props),
  /declaration footer/
);
// 最初のブロックを消して最後のブロックを保持する更新は成立する
const lastBlockKept = await toolUpdateIssueBody(env, {
  repo: "the9ball/.dotfiles", number: 67, body: "書き換えた本文" + FOOTER_TASK2,
  expected_body_sha256: sha256(store.issue67.body),
}, props);
assert.equal(lastBlockKept.number, 67);
console.log("footer marker prefix and last block PASS");

// ---- クローズと Ready / Draft の許可リスト検査、mutation の ID (P3-4) ----
calls.length = 0;
await assert.rejects(
  () => toolCloseIssue(env, { repo: "the9ball/sandbox", number: 55 }, props),
  /installation/
);
await assert.rejects(
  () => toolSetPullRequestDraft(env, { repo: "the9ball/sandbox", number: 7, draft: false }, props),
  /installation/
);
assert.equal(patchCalls().length, 0);
assert.equal(graphqlCalls().length, 0);
// mutation には GET で得た PR の node_id をそのまま送る
store.pr7.draft = true;
calls.length = 0;
const readyForIdCheck = await toolSetPullRequestDraft(env, { repo: "the9ball/.dotfiles", number: 7, draft: false }, props);
assert.equal(readyForIdCheck.changed, true);
assert.equal(graphqlCalls().length, 1);
assert.equal(JSON.parse(graphqlCalls()[0].opts.body).variables.id, store.pr7.node_id);
console.log("close and draft installation and mutation id PASS");

// ---- 応答確認の追加ケース: タイトル・番号・state_reason (P3-4) ----
// 要求と違うタイトルが返ったら結果不明
patchOverride = () => jsonResponse(200, { id: 111, number: 42, title: "tampered title", body: store.issue42.body, html_url: store.issue42.html_url, user: store.issue42.user, state: "open" });
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, title: "requested title", expected_title_sha256: sha256(store.issue42.title) }, props),
  /outcome is unknown/
);
// 要求と違う番号が返っても結果不明
patchOverride = (payload) => jsonResponse(200, { id: 111, number: 43, title: store.issue42.title, body: payload.body, html_url: store.issue42.html_url, user: store.issue42.user, state: "open" });
await assert.rejects(
  () => toolUpdateIssueBody(env, { repo: "the9ball/.dotfiles", number: 42, body: "v3 body\n" + FOOTER, expected_body_sha256: sha256(store.issue42.body) }, props),
  /outcome is unknown/
);
patchOverride = null;
// クローズで要求と違う state_reason が返ったら結果不明
store.issue55.state = "open";
patchOverride = () => jsonResponse(200, { id: 333, number: 55, title: "to close", body: "b", html_url: store.issue55.html_url, user: store.issue55.user, state: "closed", state_reason: "not_planned" });
await assert.rejects(
  () => toolCloseIssue(env, { repo: "the9ball/.dotfiles", number: 55 }, props),
  /outcome is unknown/
);
patchOverride = null;
console.log("response verification extra PASS");

// ---- タイトルの前後の空白は送信前に取り除く (P3-5) ----
calls.length = 0;
const trimmedTitleResult = await toolUpdateIssueBody(env, {
  repo: "the9ball/.dotfiles", number: 42, title: "  padded title  ",
  expected_title_sha256: sha256(store.issue42.title),
}, props);
assert.equal(trimmedTitleResult.title, "padded title");
assert.equal(JSON.parse(patchCalls()[0].opts.body).title, "padded title");
assert.equal(store.issue42.title, "padded title");
console.log("title trim PASS");

// ---- handleMcp の分岐: github_close_issue が実際にクローズへ届く (P3-4) ----
store.issue55.state = "open";
const mcpReq = (msg) => ({ json: async () => msg });
const routedClose = await handleMcp(env, mcpReq({
  jsonrpc: "2.0", id: 99, method: "tools/call",
  params: { name: "github_close_issue", arguments: { repo: "the9ball/.dotfiles", number: 55 } },
}), props);
assert.equal(routedClose.result.isError, undefined);
const routedCloseOut = JSON.parse(routedClose.result.content[0].text);
assert.equal(routedCloseOut.state, "closed");
assert.equal(routedCloseOut.changed, true);
assert.equal(store.issue55.state, "closed");
console.log("handleMcp close issue route PASS");

console.log("write-tools test PASS (all)");
