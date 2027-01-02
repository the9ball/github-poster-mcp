import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// src/index.js からツール実装と handleMcp を取り出す (export していないため該当範囲を評価)
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("// /mcp の実処理");
assert.ok(start >= 0 && end > start, "extraction range found");
const { handleMcp, TOKEN_CACHE } = eval(src.slice(start, end) + "\n;({ handleMcp, TOKEN_CACHE });");
TOKEN_CACHE.token = "mock";
TOKEN_CACHE.expiresAt = Date.now() + 3600000;

let posts = 0;
globalThis.fetch = async (url, opts) => {
  if (String(url).includes("/installation/repositories")) {
    return Response.json({ total_count: 1, repositories: [{ full_name: "the9ball/x" }] });
  }
  assert.equal(opts.method, "POST");
  posts++;
  return Response.json({ id: 77, html_url: "https://github.com/the9ball/x/issues/1#c", user: { login: "bot" } }, { status: 201 });
};

const logs = [];
const errors = [];
console.log = (line) => logs.push(line);
console.error = (line) => errors.push(line);

// failures 回だけ失敗する KV でコメントを投稿する
async function run(failures, saved = new Map(), kv = true) {
  posts = logs.length = errors.length = 0;
  let puts = 0;
  const keys = new Set();
  const env = !kv ? {} : { AUDIT: { put: async (k, v) => { keys.add(k); if (++puts <= failures) throw new Error("kv down"); saved.set(k, v); } } };
  const res = await handleMcp(env, { json: async () => ({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "github_post_comment", arguments: { repo: "the9ball/x", number: 1, body: "SECRET-BODY", task_id: "T-1" } },
  }) }, { login: "the9ball" });
  assert.equal(posts, 1, "the GitHub write is never repeated");
  assert.equal(res.result.isError, undefined);
  assert.equal(JSON.parse(res.result.content[0].text).id, 77);
  assert.equal(env.auditFailures, undefined, "shared env must stay untouched");
  assert.ok(![...logs, ...errors, ...saved.values()].join().includes("SECRET-BODY"));
  assert.equal(JSON.parse(logs[0]).audit.task_id, "T-1");
  assert.ok(keys.size <= 1, "retries reuse the same key");
  return { saved, puts, content: res.result.content };
}

for (const failures of [0, 2]) {
  const r = await run(failures);
  assert.equal(r.puts, failures + 1);
  assert.equal(r.saved.size, 1);
  assert.equal(JSON.parse([...r.saved.values()][0]).comment_id, 77);
  assert.equal(JSON.parse([...r.saved.values()][0]).oauth_login, "the9ball");
  assert.equal(r.content.length, 1);
  assert.equal(errors.length, 0);
}

const lost = await run(Infinity);
assert.equal(lost.puts, 3);
assert.equal(lost.content.length, 2);
assert.match(lost.content[1].text, /The operation succeeded; do not retry/);
assert.doesNotMatch(lost.content[1].text, /per-item results/, "single-write tools retain their original warning");
const record = JSON.parse(errors[0]);
assert.equal(record.audit_persist_failed, "kv down");
assert.equal(record.audit.comment_id, 77);

// 同じ時刻・同じ ID の 2 操作は、上書きされずに 2 件残る。
const RealDate = Date;
const fixed = Date.now();
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [fixed])); }
  static now() { return fixed; }
};
const both = new Map();
await run(0, both);
await run(0, both);
globalThis.Date = RealDate;
assert.equal(both.size, 2);
assert.equal(new Set([...both.values()].map((v) => JSON.parse(v).ts)).size, 1);

// KV がない環境 (プレビューなど) では console だけに残し、失敗扱いにしない。
const noKv = await run(0, new Map(), false);
assert.equal(noKv.puts, 0);
assert.equal(noKv.content.length, 1);
assert.equal(logs.length, 1);
assert.equal(errors.length, 0);

// 監査ログの控えが消えたり、自動ログが戻ったりする設定変更を検出する。
const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
assert.match(toml, /^\[\[kv_namespaces\]\]\nbinding = "AUDIT"$/m);
assert.match(toml, /^\[observability\.logs\]\nenabled = true\ninvocation_logs = false\nhead_sampling_rate = 1$/m);
assert.match(toml, /^\[observability\.traces\]\nenabled = false$/m);
assert.match(toml, /^redact_query_string = true$/m);

process.stdout.write("audit tests passed\n");
