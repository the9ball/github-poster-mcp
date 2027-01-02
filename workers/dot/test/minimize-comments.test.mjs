import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";

const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("// /mcp の実処理");
const { handleMcp, TOKEN_CACHE, TOOLS } = eval(src.slice(start, end) + "\n;({handleMcp, TOKEN_CACHE, TOOLS});");
const repo = "owner/Mixed";
const PR = { number: 17, node_id: "PR_17", base: { repo: { full_name: repo } } };
const params = i => ({ id: 100 + i, node_id: "IC_" + i, expected_author: "muse-app[bot]" });
const rest = i => ({ id: 100 + i, node_id: "IC_" + i,
  issue_url: "https://api.github.com/repos/" + repo + "/issues/17", user: { type: "Bot", id: 42, login: "MUSE-app[bot]" }, body: "SECRET_BODY" });
const state = (isMinimized = false, minimizedReason = null) => ({ isMinimized, minimizedReason });
const node = i => ({ __typename: "IssueComment", id: "IC_" + i, repository: { nameWithOwner: repo },
  pullRequest: { id: PR.node_id, number: 17 }, author: { __typename: "Bot", login: "Muse-App", databaseId: 42 },
  ...state(), viewerCanMinimize: true, viewerCanUnminimize: true });
const mutationResult = (i, minimize, overrides = {}) => {
  const field = minimize ? "minimizeComment" : "unminimizeComment";
  return { data: { [field]: { [minimize ? "minimizedComment" : "unminimizedComment"]: {
    __typename: "IssueComment", id: "IC_" + i, ...state(minimize, minimize ? "resolved" : null), ...overrides,
  } } } };
};
const forbidden = (minimize, type = "FORBIDDEN") => ({ data: { [minimize ? "minimizeComment" : "unminimizeComment"]: null },
  errors: [{ type, message: "SECRET_UPSTREAM" }] });
const response = (body, status = 200, headers) => Response.json(body, { status, headers });
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const app = { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }) };

const realLog = console.log, realError = console.error, realNow = Date.now, realTimeout = globalThis.setTimeout;
let clock = Date.now();
Date.now = () => clock;
globalThis.setTimeout = (resolve, ms) => { clock += ms; resolve(); };

// All I/O is fake. Assert the exact fixed request forms and record dispatch/return order.
async function run(config = {}) {
  const events = [], calls = [], audits = [], logs = [], errors = [];
  let puts = 0;
  console.log = line => logs.push(line);
  console.error = line => errors.push(line);
  TOKEN_CACHE.token = config.cold ? null : "synthetic";
  TOKEN_CACHE.expiresAt = clock + 3600000;
  const minimize = !config.unminimize;
  const args = { repo: "OWNER/mixed", number: 17, task_id: "test", comments: [params(0), params(1)], ...config.args };
  const seen = new Map();
  globalThis.fetch = async (url, opts = {}) => {
    assert.ok(url.startsWith("https://api.github.com/"), "no external host");
    assert.equal(opts.redirect, "manual");
    const path = url.slice("https://api.github.com".length);
    const data = opts.body && JSON.parse(opts.body);
    const call = { path, method: opts.method, data, at: clock };
    calls.push(call);
    if (path === "/app/installations") {
      assert.equal(opts.method, "GET");
      return response([{ id: 123 }]);
    }
    if (path === "/app/installations/123/access_tokens") {
      assert.equal(opts.method, "POST");
      return response({ token: "synthetic", expires_at: new Date(clock + 3600000).toISOString() });
    }
    assert.equal(opts.headers.Authorization, "Bearer synthetic");
    if (path.startsWith("/installation/repositories?")) {
      const count = config.repoCount ?? 1;
      const page = Number(new URL(url).searchParams.get("page"));
      const repositories = Array.from({ length: Math.min(100, count - (page - 1) * 100) },
        (_, j) => ({ full_name: page === 1 && j === 0 ? repo : "other/r-" + page + "-" + j }));
      return response({ total_count: config.inconsistent && page > 1 ? count + 1 : count, repositories });
    }
    if (path === "/repos/" + repo + "/pulls/17") return config.pr || response(PR);
    const restMatch = path.match(/^\/repos\/owner\/Mixed\/issues\/comments\/(\d+)$/);
    if (restMatch) {
      const i = Number(restMatch[1]) - 100;
      assert.equal(opts.method, "GET");
      events.push("rest" + i);
      return config.rest?.(i) || response(rest(i));
    }
    assert.equal(path, "/graphql");
    assert.equal(opts.method, "POST");
    assert.deepEqual(Object.keys(data).sort(), ["query", "variables"]);
    assert.deepEqual(Object.keys(data.variables), ["id"]);
    const i = Number(data.variables.id.slice(3));
    assert.equal(data.variables.id, "IC_" + i);
    if (data.query.startsWith("query")) {
      assert.match(data.query, /node\(id: \$id\).*__typename.*IssueComment.*repository \{ nameWithOwner \}.*pullRequest \{ id number \}.*author \{ __typename login \.\.\. on Bot \{ databaseId \} \}.*isMinimized minimizedReason viewerCanMinimize viewerCanUnminimize/);
      events.push("query" + i);
      const n = seen.get(i) || 0;
      seen.set(i, n + 1);
      return config.query?.(i, n) || response({ data: { node: { ...node(i), ...state(!minimize, minimize ? null : "RESOLVED") } } });
    }
    assert.match(data.query, minimize
      ? /^mutation\(\$id: ID!\).*minimizeComment\(input: \{ subjectId: \$id, classifier: RESOLVED \}\).*minimizedComment.*\.\.\. on IssueComment \{ id isMinimized minimizedReason \}/
      : /^mutation\(\$id: ID!\).*unminimizeComment\(input: \{ subjectId: \$id \}\).*unminimizedComment.*\.\.\. on IssueComment \{ id isMinimized minimizedReason \}/);
    events.push("mutation" + i);
    call.mutation = true;
    return config.mutation?.(i) || response(mutationResult(i, minimize));
  };
  const env = { ...app, AUDIT: { put: async (key, value) => {
    ++puts;
    const record = JSON.parse(value);
    events.push("audit" + record.index);
    if (config.kvFails) throw new Error("SECRET_KV");
    audits.push({ key, record });
    if (config.expireAfterFirst && record.index === 0) clock += 3600000;
  } } };
  const res = await handleMcp(env, { json: async () => ({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: minimize ? "github_minimize_comments" : "github_unminimize_comments", arguments: args } }) }, { login: "owner" });
  const mutations = calls.filter(c => c.mutation);
  if (!res.result.isError) {
    const out = JSON.parse(res.result.content[0].text);
    assert.equal(out.count, out.succeeded + out.failed + out.unknown_count + out.not_attempted_count);
    assert.equal(out.count, args.comments.length);
    assert.ok(out.results.every((r, i) => r.index === i && r.id === args.comments[i].id && r.node_id === args.comments[i].node_id));
    assert.equal(out.changed_count, out.results.filter(r => r.changed === true).length);
    assert.equal(logs.length, out.count);
    if (!config.kvFails) assert.equal(audits.length, out.count);
  }
  assert.ok(calls.length <= 50);
  assert.ok(puts <= 30);
  assert.ok(!JSON.stringify({ res, audits, logs, errors }).includes("SECRET_"), "no body, raw API errors or KV errors");
  return { out: res.result.isError ? null : JSON.parse(res.result.content[0].text), res, calls, mutations, events, audits, puts };
}

try {
  assert.equal(TOOLS.length, 30);
  for (const name of ["github_minimize_comments", "github_unminimize_comments"]) {
    const t = TOOLS.find(x => x.name === name);
    assert.deepEqual(t.inputSchema.required, ["repo", "number", "comments", "task_id"]);
    assert.equal(t.inputSchema.additionalProperties, false);
    assert.equal(t.inputSchema.properties.comments.maxItems, 10);
    assert.equal(t.inputSchema.properties.comments.items.additionalProperties, false);
  }
  for (const unminimize of [false, true]) {
    const r = await run({ unminimize });
    assert.ok(r.out, "normal call must succeed through fixed manual-redirect transport");
    assert.equal(r.out.changed_count, 2);
    assert.deepEqual(r.events, ["rest0", "query0", "mutation0", "audit0", "rest1", "query1", "mutation1", "audit1"]);
    assert.ok(r.mutations[1].at - r.mutations[0].at >= 1000);
    const secondRest = r.calls.find(c => c.path.endsWith("/comments/101"));
    assert.ok(secondRest.at - r.mutations[0].at >= 1000, "wait before identity recheck");
    assert.equal(r.audits[0].record.tool, unminimize ? "github_unminimize_comments" : "github_minimize_comments");
    assert.equal(r.audits[0].record.task_id, "test");
    assert.equal(r.audits[0].record.oauth_login, "owner");
  }
  console.log = realLog; console.log("normal minimize/unminimize, audit/wait/sequence PASS");

  for (const unminimize of [false, true]) {
    const r = await run({ unminimize, query: i => response({ data: { node: { ...node(i), ...state(!unminimize, unminimize ? null : "spam"),
      viewerCanMinimize: false, viewerCanUnminimize: false } } }) });
    assert.equal(r.out.succeeded, 2);
    assert.equal(r.out.changed_count, 0);
    assert.equal(r.mutations.length, 0);
    assert.equal(r.out.results[0].minimizedReason, unminimize ? null : "spam");
  }
  for (const reason of ["spam", null, "outdated"]) {
    const r = await run({ unminimize: true, query: i => response({ data: { node: { ...node(i), ...state(true, reason) } } }) });
    assert.equal(r.out.failed, 2); assert.equal(r.mutations.length, 0);
  }
  for (const reason of ["RESOLVED", "resolved"]) {
    const r = await run({ unminimize: true, query: i => response({ data: { node: { ...node(i), ...state(true, reason) } } }) });
    assert.equal(r.out.changed_count, 2); assert.equal(r.mutations.length, 2);
  }
  const caseFold = await run({ args: { comments: [{ ...params(0), expected_author: "MUSE-APP[BOT]" }] } });
  assert.equal(caseFold.out.changed_count, 1);
  const uppercase = await run({ mutation: i => response(mutationResult(i, true, { minimizedReason: "RESOLVED" })) });
  assert.equal(uppercase.out.results[0].minimizedReason, "RESOLVED");
  const deniedRelease = await run({ unminimize: true, query: i => response({ data: { node: { ...node(i), ...state(true, "RESOLVED"), viewerCanUnminimize: false } } }) });
  assert.equal(deniedRelease.out.failed, 2); assert.equal(deniedRelease.out.results[0].minimizedReason, "RESOLVED");
  const noPerm = await run({ query: i => response({ data: { node: { ...node(i), viewerCanMinimize: false } } }) });
  assert.equal(noPerm.out.failed, 2); assert.equal(noPerm.mutations.length, 0);
  console.log = realLog; console.log("idempotence before permission, protected reason, case-insensitive resolved PASS");

  for (const change of [
    r => ({ ...r, id: 999 }), r => ({ ...r, node_id: "other" }), r => ({ ...r, issue_url: r.issue_url.replace("/17", "/18") }),
    r => ({ ...r, issue_url: r.issue_url.replace(repo, "owner/other") }),
    r => ({ ...r, user: { ...r.user, type: "User" } }), r => ({ ...r, user: { ...r.user, type: "Organization" } }),
    r => ({ ...r, user: { ...r.user, login: "muse-app" } }), r => ({ ...r, user: { ...r.user, id: 0 } }),
  ]) {
    const r = await run({ rest: i => response(i ? rest(i) : change(rest(i))) });
    assert.equal(r.out.failed, 1); assert.deepEqual(r.mutations.map(c => c.data.variables.id), ["IC_1"]);
  }
  for (const override of [
    { __typename: "PullRequestReviewComment" }, { id: "otherID" }, { repository: { nameWithOwner: "owner/other" } },
    { pullRequest: null }, { pullRequest: { id: PR.node_id, number: 18 } }, { pullRequest: { id: "PR_OTHER", number: 17 } },
    { author: { __typename: "User", login: "Muse-App", databaseId: 42 } },
    { author: { __typename: "Bot", login: "Muse-App[bot]", databaseId: 42 } },
    { author: { __typename: "Bot", login: "Muse-App", databaseId: 43 } },
    { author: null }, { isMinimized: null }, { minimizedReason: undefined },
  ]) {
    const r = await run({ query: i => response({ data: { node: { ...node(i), ...(!i && override) } } }) });
    assert.equal(r.out.failed, 1); assert.deepEqual(r.mutations.map(c => c.data.variables.id), ["IC_1"]);
  }
  for (const args of [
    { allow_user_comment: true }, { number: 2 ** 53 }, { repo: 5 }, { task_id: " \n" },
    { comments: [] }, { comments: Array.from({ length: 11 }, (_, i) => params(i)) },
    { comments: [params(0), params(0)] }, { comments: [params(0), { ...params(1), node_id: params(0).node_id }] },
    { comments: [{ ...params(0), unknown: true }] }, { comments: [{ ...params(0), id: "100" }] },
    { comments: [{ ...params(0), node_id: "newline\n" }] }, { comments: [{ ...params(0), node_id: "x".repeat(257) }] },
    { comments: [{ ...params(0), expected_author: "human" }] }, { comments: [{ ...params(0), expected_author: "bot[bot]\n" }] },
  ]) {
    const r = await run({ args });
    assert.equal(r.res.result.isError, true); assert.equal(r.calls.length, 0);
  }
  for (const pr of [response({ ...PR, number: 18 }), response({ ...PR, base: { repo: { full_name: "owner/other" } } }), response({ ...PR, node_id: null }), response({}, 404)]) {
    const r = await run({ pr }); assert.equal(r.res.result.isError, true); assert.equal(r.mutations.length, 0);
  }
  console.log = realLog; console.log("input boundaries, PR/REST/GraphQL target/author dual identity PASS");

  // Before writing, only a confirmed per-item rejection may leave later items eligible.
  const nodeRefusal = () => ({ data: { node: null }, errors: [{ type: "FORBIDDEN" }] });
  for (const badQuery of [
    () => response(nodeRefusal(), 500),
    () => response(nodeRefusal(), 302, { location: "https://elsewhere.invalid/" }),
    () => response({ ...nodeRefusal(), data: { node: node(0) } }),
    () => response({ ...nodeRefusal(), data: { node: node(0) } }, 403),
    () => response({ data: { node: null }, errors: [{ type: "OTHER" }] }),
    () => response({ data: { node: 42 } }),
  ]) {
    const r = await run({ query: i => i ? null : badQuery() });
    assert.equal(r.out.not_attempted_count, 2); assert.equal(r.mutations.length, 0);
    assert.equal(r.events.filter(e => e === "rest1" || e === "query1").length, 0);
  }
  for (const perItem of [
    () => response(nodeRefusal(), 200),
    () => response(nodeRefusal(), 403),
    () => response({ message: "Not Found" }, 404),
    () => response({ data: { node: null } }),
  ]) {
    const r = await run({ query: i => i ? null : perItem() });
    assert.equal(r.out.failed, 1); assert.equal(r.out.changed_count, 1);
    assert.deepEqual(r.mutations.map(c => c.data.variables.id), ["IC_1"]);
  }

  for (const type of ["FORBIDDEN", "NOT_FOUND"]) {
    const r = await run({ mutation: i => i ? null : response(forbidden(true, type)) });
    assert.equal(r.out.failed, 1); assert.equal(r.out.changed_count, 1);
    assert.deepEqual(r.events.slice(0, 6), ["rest0", "query0", "mutation0", "query0", "audit0", "rest1"]);
  }
  for (const readback of [
    response({ data: { node: { ...node(0), ...state(true, "resolved") } } }),
    response({ data: { node: null }, errors: [{ type: "FORBIDDEN" }] }),
    response({ data: { node: node(0) } }, 200, { "x-ratelimit-remaining": "0" }),
  ]) {
    const r = await run({ mutation: () => response(forbidden(true)), query: (i, n) => n ? readback : null });
    assert.equal(r.out.unknown_count, 1); assert.equal(r.out.not_attempted_count, 1); assert.equal(r.mutations.length, 1);
  }
  for (const mutation of [
    () => response({ ...mutationResult(0, true), errors: [{ type: "FORBIDDEN" }] }),
    () => response(mutationResult(0, true, { id: "wrong" })),
    () => response(mutationResult(0, true, { minimizedReason: "spam" })),
    () => response(mutationResult(0, true, { isMinimized: false })),
    () => response(mutationResult(0, true, { __typename: "PullRequestReviewComment" })),
    () => response({ data: { minimizeComment: null }, errors: [{ type: "OTHER" }] }),
    () => response({}, 503), () => response({}, 302, { location: "https://elsewhere.invalid/" }),
    () => { throw new Error("SECRET_UPSTREAM"); },
  ]) {
    const r = await run({ mutation });
    assert.equal(r.out.unknown_count, 1); assert.equal(r.out.not_attempted_count, 1); assert.equal(r.mutations.length, 1);
    assert.equal(r.out.results[0].ok, null); assert.equal(r.out.results[0].changed, null);
  }
  const changedReadback = await run({ mutation: () => response(forbidden(true)), query: (i, n) => n ? response({ data: { node: { ...node(i), ...state(true, "resolved") } } }) : null });
  assert.equal(changedReadback.out.results[0].isMinimized, true); assert.equal(changedReadback.out.results[0].ok, null);
  for (const config of [{ rest: () => response(null) }, { query: () => response({}) }]) {
    const r = await run(config);
    assert.equal(r.out.not_attempted_count, 2); assert.equal(r.mutations.length, 0);
  }
  console.log = realLog; console.log("fixed mutation payload, readback, confirmed rejection, unknown no resend PASS");

  for (const limit of [
    () => response({}, 401), () => response({}, 429),
    () => response(forbidden(true), 403, { "retry-after": "5" }),
    () => response({ ...forbidden(true), errors: [{ type: "FORBIDDEN", message: "rate limit reached SECRET_UPSTREAM" }] }),
    () => response({ data: { minimizeComment: null }, errors: [{ type: "RATE_LIMITED" }] }),
    () => response(forbidden(true), 200, { "x-ratelimit-remaining": "0" }),
  ]) {
    const before = await run({ rest: () => limit() });
    assert.equal(before.out.not_attempted_count, 2); assert.equal(before.mutations.length, 0);
    const queryStop = await run({ query: () => limit() });
    assert.equal(queryStop.out.not_attempted_count, 2); assert.equal(queryStop.mutations.length, 0);
    const after = await run({ mutation: () => limit() });
    assert.equal(after.out.unknown_count, 1); assert.equal(after.out.not_attempted_count, 1);
    assert.equal(after.mutations.length, 1);
    assert.equal(after.events.filter(e => e === "query0").length, 1, "global stop before readback");
  }
  const expiry = await run({ expireAfterFirst: true });
  assert.equal(expiry.out.changed_count, 1); assert.equal(expiry.out.not_attempted_count, 1);
  assert.equal(expiry.calls.filter(c => c.path.endsWith("/access_tokens")).length, 0);
  const remainingZero = await run({ mutation: () => response(mutationResult(0, true), 200, { "x-ratelimit-remaining": "0" }) });
  assert.equal(remainingZero.out.changed_count, 1); assert.equal(remainingZero.out.results[0].ok, true);
  assert.equal(remainingZero.out.not_attempted_count, 1); assert.equal(remainingZero.out.unknown_count, 0);
  const ambiguousZero = await run({ mutation: () => response(mutationResult(0, true), 200, { "x-ratelimit-remaining": "0", "retry-after": "10" }) });
  assert.equal(ambiguousZero.out.unknown_count, 1); assert.equal(ambiguousZero.out.not_attempted_count, 1);
  const zeroUnminimize = await run({ unminimize: true, mutation: () => response(mutationResult(0, false), 200, { "x-ratelimit-remaining": "0" }) });
  assert.equal(zeroUnminimize.out.changed_count, 1); assert.equal(zeroUnminimize.out.not_attempted_count, 1);
  console.log = realLog; console.log("global stops dominate rejection, confirmed remaining=0 preserved PASS");

  const args10 = { comments: Array.from({ length: 10 }, (_, i) => params(i)) };
  const cold = await run({ cold: true, args: args10 });
  assert.equal(cold.calls.length, 34); assert.equal(cold.out.changed_count, 10);
  const max = await run({ cold: true, args: args10, mutation: () => response(forbidden(true)) });
  assert.equal(max.calls.length, 44); assert.equal(max.out.failed, 10);
  const multi = await run({ repoCount: 101, args: args10 });
  assert.equal(multi.out.changed_count, 10); assert.equal(multi.calls.filter(c => c.path.startsWith("/installation/repositories")).length, 2);
  const inconsistent = await run({ repoCount: 101, inconsistent: true });
  assert.equal(inconsistent.res.result.isError, true); assert.equal(inconsistent.mutations.length, 0);
  const pressure = await run({ cold: true, repoCount: 801, args: args10 });
  assert.equal(pressure.res.result.isError, true); assert.equal(pressure.mutations.length, 0);
  const exhausted = await run({ cold: true, repoCount: 6000 });
  assert.equal(exhausted.res.result.isError, true); assert.equal(exhausted.calls.length, 50); assert.equal(exhausted.mutations.length, 0);
  const failure = await run({ args: args10, kvFails: true });
  assert.equal(failure.out.changed_count, 10); assert.equal(failure.puts, 30); assert.equal(failure.mutations.length, 10);
  assert.match(failure.res.result.content[1].text, /per-item results.*check GitHub before retrying/);
  assert.doesNotMatch(failure.res.result.content[1].text, /operation succeeded/i);
  console.log = realLog; console.log("cold/installation pagination/budget and maximum 30 audit puts PASS");
} finally {
  console.log = realLog; console.error = realError; Date.now = realNow; globalThis.setTimeout = realTimeout;
}
