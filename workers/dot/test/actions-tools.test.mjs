import { generateKeyPairSync } from "node:crypto";
import assert from "node:assert";

// src/index.js からツール実装を取り出す (export していないため該当範囲を評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("const McpApiHandler");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ toolListWorkflowRuns, toolGetWorkflowRun, toolGetWorkflowJobLog, handleMcp });";
const { toolListWorkflowRuns: _listRuns, toolGetWorkflowRun: _getRun, toolGetWorkflowJobLog: _getLog, handleMcp: _handleMcp } = eval(code);

// ---- テスト用 env と fetch スタブ ----
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  GITHUB_APP_ID: "6405974",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
  GITHUB_INSTALLATION_ID: "67890",
  AGENT_NAME: "dot",
};
const props = { login: "the9ball" };
// dot のツールは (env, args, props) を取るため、muse 版と同じ呼び出し形にそろえる
const toolListWorkflowRuns = (e, a) => _listRuns(e, a, props);
const toolGetWorkflowRun = (e, a) => _getRun(e, a, props);
const toolGetWorkflowJobLog = (e, a) => _getLog(e, a, props);
const handleMcp = (e, r) => _handleMcp(e, r, props);

const SHA_HEAD = "d".repeat(40);
const SHA_OTHER = "b".repeat(40);

const RUN_555 = {
  id: 555, workflow_id: 42, name: "CI", status: "completed", conclusion: "failure",
  head_branch: "feature", head_sha: SHA_HEAD, event: "pull_request",
  run_number: 12, run_attempt: 1,
  created_at: "2026-01-03T00:00:00Z", updated_at: "2026-01-03T00:10:00Z",
  html_url: "https://github.com/the9ball/.dotfiles/actions/runs/555",
  repository: { full_name: "the9ball/.dotfiles" },
};
const RUN_556 = { ...RUN_555, id: 556, repository: { full_name: "the9ball/other" } };
const RUN_558 = { ...RUN_555, id: 558 };
const RUN_559 = { ...RUN_555, id: 559 };
const JOB_777 = {
  id: 777, run_id: 555, name: "ci", status: "completed", conclusion: "failure",
  started_at: "2026-01-03T00:01:00Z", completed_at: "2026-01-03T00:09:00Z",
  steps: [
    { number: 1, name: "Set up job", status: "completed", conclusion: "success" },
    { number: 2, name: "Run tests", status: "completed", conclusion: "failure" },
  ],
};

const LOG_SMALL = "line one\nline two\nerror: boom\n";
const LOG_BIG = ("a".repeat(99) + "\n").repeat(3000) + "FINAL ERROR LINE";
const LOG_URL = "https://downloads.example.invalid/log.txt";
const enc = (s) => new TextEncoder().encode(s);
// ストリーミング取得用: マルチバイト文字を含む小さなログ
const LOG_STREAM_TEXT = "stream あ line one\nstream line two\n";
// 上限超過: 保持した末尾の先頭 LF の直後に不正バイト 0xff がある
const LOG_AFTER_LF_INVALID = (() => {
  const head = enc("a".repeat(262144) + "\n");
  const tail = enc("y".repeat(100) + "\n");
  const out = new Uint8Array(head.length + 1 + tail.length);
  out.set(head, 0);
  out[head.length] = 0xff;
  out.set(tail, head.length + 1);
  return out;
})();
// 上限超過: 不正バイトが末尾ウィンドウより前にある
const LOG_EARLY_INVALID = (() => {
  const rest = enc("a".repeat(300000) + "\nfinal line\n");
  const out = new Uint8Array(1 + rest.length);
  out[0] = 0xff;
  out.set(rest, 1);
  return out;
})();
// 上限超過: NUL バイトが末尾ウィンドウより前にある
const LOG_EARLY_NUL = (() => {
  const rest = enc("a".repeat(300000) + "\nfinal line\n");
  const out = new Uint8Array(1 + rest.length);
  out[0] = 0x00;
  out.set(rest, 1);
  return out;
})();
// 上限超過: 行境界がなく、マルチバイト文字が切り出し位置で分割される
const LOG_MULTIBYTE_TAIL = (() => {
  const head = enc("head\n");
  const body = enc("あ".repeat(100000));
  const out = new Uint8Array(head.length + body.length);
  out.set(head, 0);
  out.set(body, head.length);
  return out;
})();

function makeByteRes(bytes, { stream = false, chunkSize = 5 } = {}) {
  const res = {
    ok: true, status: 200,
    headers: { get: () => null },
    json: async () => { throw new Error("not json"); },
    text: async () => "",
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
  if (stream) {
    res.arrayBuffer = async () => { throw new Error("arrayBuffer must not be used when a stream is available"); };
    res.body = {
      getReader: () => {
        let off = 0;
        return {
          read: async () => {
            if (off >= bytes.length) return { done: true, value: undefined };
            const value = bytes.subarray(off, Math.min(bytes.length, off + chunkSize));
            off += value.length;
            return { done: false, value };
          },
        };
      },
    };
  }
  return res;
}


const calls = [];
const allCalls = [];
function makeRes({ status = 200, jsonObj, textBody, location }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n) => (String(n).toLowerCase() === "location" ? (location || null) : null) },
    json: async () => jsonObj,
    text: async () => (textBody !== undefined ? textBody : JSON.stringify(jsonObj)),
    arrayBuffer: async () => {
      const buf = Buffer.from(textBody !== undefined ? textBody : "", "utf8");
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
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
    return makeRes({ status: 201, jsonObj: { token: "test-token", expires_at: new Date(Date.now() + 3600e3).toISOString() } });
  }
  if (url === LOG_URL) return makeRes({ status: 200, textBody: LOG_SMALL });
  if (url === "https://downloads.example.invalid/big.txt") return makeRes({ status: 200, textBody: LOG_BIG });
  if (url === "https://downloads.example.invalid/bin.txt") {
    return {
      ok: true, status: 200,
      headers: { get: () => null },
      json: async () => { throw new Error("not json"); },
      text: async () => "",
      arrayBuffer: async () => new Uint8Array([0x41, 0x00, 0x42]).buffer,
    };
  }
  if (url === "https://downloads.example.invalid/again.txt") {
    return makeRes({ status: 302, location: "https://downloads.example.invalid/final.txt" });
  }
  if (url === "https://downloads.example.invalid/stream.txt") return makeByteRes(enc(LOG_STREAM_TEXT), { stream: true });
  if (url === "https://downloads.example.invalid/after-lf-invalid.txt") return makeByteRes(LOG_AFTER_LF_INVALID);
  if (url === "https://downloads.example.invalid/early-invalid.txt") return makeByteRes(LOG_EARLY_INVALID);
  if (url === "https://downloads.example.invalid/early-nul.txt") return makeByteRes(LOG_EARLY_NUL);
  if (url === "https://downloads.example.invalid/multibyte.txt") return makeByteRes(LOG_MULTIBYTE_TAIL);
  if (url === "https://downloads.example.invalid/utf8.txt") {
    return {
      ok: true, status: 200,
      headers: { get: () => null },
      json: async () => { throw new Error("not json"); },
      text: async () => "",
      arrayBuffer: async () => new Uint8Array([0x41, 0xff, 0x42]).buffer,
    };
  }
  const R = "https://api.github.com/repos/the9ball/.dotfiles";
  if (url.startsWith(`${R}/actions/runs?`)) {
    const q = new URL(url).searchParams;
    if (q.get("branch") === "nototal") return makeRes({ status: 200, jsonObj: { workflow_runs: [] } });
    if (q.get("branch") === "badentry") {
      return makeRes({ status: 200, jsonObj: { total_count: 1, workflow_runs: [{ id: 1, status: "completed" }] } });
    }
    if (q.get("branch") === "feature") {
      return makeRes({ status: 200, jsonObj: { total_count: 1, workflow_runs: [RUN_555] } });
    }
    if (q.get("status") === "failure") {
      return makeRes({ status: 200, jsonObj: { total_count: 1, workflow_runs: [RUN_555] } });
    }
    if (q.get("per_page") === "2") {
      return makeRes({ status: 200, jsonObj: { total_count: 5, workflow_runs: [RUN_555, { ...RUN_555, id: 554, head_sha: SHA_OTHER }] } });
    }
    return makeRes({ status: 200, jsonObj: { total_count: 2, workflow_runs: [RUN_555, { ...RUN_555, id: 554, head_sha: SHA_OTHER }] } });
  }
  if (url === `${R}/actions/runs/555`) return makeRes({ status: 200, jsonObj: RUN_555 });
  if (url === `${R}/actions/runs/556`) return makeRes({ status: 200, jsonObj: RUN_556 });
  if (url === `${R}/actions/runs/558`) return makeRes({ status: 200, jsonObj: RUN_558 });
  if (url === `${R}/actions/runs/559`) return makeRes({ status: 200, jsonObj: RUN_559 });
  if (url === `${R}/actions/runs/555/jobs?per_page=100`) {
    return makeRes({ status: 200, jsonObj: { total_count: 1, jobs: [JOB_777] } });
  }
  if (url === `${R}/actions/runs/558/jobs?per_page=100`) {
    return makeRes({ status: 200, jsonObj: { total_count: 150, jobs: [{ ...JOB_777, id: 888, run_id: 558 }] } });
  }
  if (url === `${R}/actions/runs/559/jobs?per_page=100`) {
    return makeRes({ status: 200, jsonObj: { total_count: 1, jobs: [{ ...JOB_777, id: 889, run_id: 999 }] } });
  }
  if (url === `${R}/actions/jobs/777`) return makeRes({ status: 200, jsonObj: JOB_777 });
  if (url === `${R}/actions/jobs/778`) return makeRes({ status: 200, jsonObj: { ...JOB_777, id: 778 } });
  if (url === `${R}/actions/jobs/779`) return makeRes({ status: 200, jsonObj: { ...JOB_777, id: 779 } });
  if (url === `${R}/actions/jobs/780`) return makeRes({ status: 200, jsonObj: { ...JOB_777, id: 780 } });
  if (url === `${R}/actions/jobs/781`) return makeRes({ status: 200, jsonObj: { ...JOB_777, id: 781 } });
  if (url === `${R}/actions/jobs/782`) return makeRes({ status: 200, jsonObj: { ...JOB_777, id: 782 } });
  if (url === `${R}/actions/jobs/783`) return makeRes({ status: 200, jsonObj: { ...JOB_777, id: 999 } });
  if (url === `${R}/actions/jobs/784`) return makeRes({ status: 200, jsonObj: { ...JOB_777, id: 784 } });
  if (url === `${R}/actions/jobs/785`) return makeRes({ status: 200, jsonObj: { ...JOB_777, id: 785 } });
  if (url === `${R}/actions/jobs/790`) return makeRes({ status: 200, jsonObj: { ...JOB_777, id: 790 } });
  if (url === `${R}/actions/jobs/789`) return makeRes({ status: 200, jsonObj: { ...JOB_777, id: 789 } });
  if (url === `${R}/actions/jobs/788`) return makeRes({ status: 200, jsonObj: { ...JOB_777, id: 788 } });
  if (url === `${R}/actions/jobs/787`) return makeRes({ status: 200, jsonObj: { ...JOB_777, id: 787 } });
  if (url === `${R}/actions/jobs/786`) return makeRes({ status: 200, jsonObj: { ...JOB_777, id: 786 } });
  if (url === `${R}/actions/jobs/777/logs`) return makeRes({ status: 302, location: LOG_URL });
  if (url === `${R}/actions/jobs/778/logs`) return makeRes({ status: 302, location: "https://downloads.example.invalid/bin.txt" });
  if (url === `${R}/actions/jobs/779/logs`) return makeRes({ status: 302, location: "https://downloads.example.invalid/big.txt" });
  if (url === `${R}/actions/jobs/780/logs`) return makeRes({ status: 200, textBody: LOG_SMALL });
  if (url === `${R}/actions/jobs/781/logs`) return makeRes({ status: 302, location: "http://downloads.example.invalid/insecure.txt" });
  if (url === `${R}/actions/jobs/782/logs`) return makeRes({ status: 403, jsonObj: { message: "Forbidden" } });
  if (url === `${R}/actions/jobs/784/logs`) return makeRes({ status: 302, location: "https://downloads.example.invalid/again.txt" });
  if (url === `${R}/actions/jobs/785/logs`) return makeRes({ status: 302, location: "https://downloads.example.invalid/utf8.txt" });
  if (url === `${R}/actions/jobs/790/logs`) return makeRes({ status: 302, location: "https://downloads.example.invalid/multibyte.txt" });
  if (url === `${R}/actions/jobs/789/logs`) return makeRes({ status: 302, location: "https://downloads.example.invalid/early-nul.txt" });
  if (url === `${R}/actions/jobs/788/logs`) return makeRes({ status: 302, location: "https://downloads.example.invalid/early-invalid.txt" });
  if (url === `${R}/actions/jobs/787/logs`) return makeRes({ status: 302, location: "https://downloads.example.invalid/after-lf-invalid.txt" });
  if (url === `${R}/actions/jobs/786/logs`) return makeRes({ status: 302, location: "https://downloads.example.invalid/stream.txt" });
  if (url.startsWith(`${R}/actions/`)) return makeRes({ status: 404, jsonObj: { message: "Not Found" } });
  throw new Error(`unexpected fetch: ${method} ${url}`);
};

const auditPuts = [];
const envAudit = { ...env, AUDIT: { put: async () => { auditPuts.push(1); } } };
function resetCalls() { calls.length = 0; }

// ---- list_workflow_runs: 正常系 ----
resetCalls();
const list = await toolListWorkflowRuns(envAudit, { repo: "the9ball/.dotfiles" });
assert.equal(list.count, 2);
assert.equal(list.total_count, 2);
assert.equal(list.truncated, false);
assert.equal(list.limit, 30);
assert.equal(list.workflow_runs[0].id, 555);
assert.equal(list.workflow_runs[0].name, "CI");
assert.equal(list.workflow_runs[0].conclusion, "failure");
assert.equal(list.workflow_runs[0].head_sha, SHA_HEAD);
assert.ok(calls.some((c) => c.url.includes("/actions/runs?") && c.url.includes("per_page=30")), "limit is passed as per_page");
console.log("list workflow runs PASS");

// ---- list_workflow_runs: 絞り込みと切り詰めの明示 ----
const byBranch = await toolListWorkflowRuns(env, { repo: "the9ball/.dotfiles", branch: "feature" });
assert.equal(byBranch.count, 1);
assert.ok(calls[calls.length - 1].url.includes("branch=feature"), "branch filter is passed");
const byStatus = await toolListWorkflowRuns(env, { repo: "the9ball/.dotfiles", status: "failure" });
assert.equal(byStatus.count, 1);
const limited = await toolListWorkflowRuns(env, { repo: "the9ball/.dotfiles", limit: 2 });
assert.equal(limited.count, 2);
assert.equal(limited.total_count, 5);
assert.equal(limited.truncated, true);
console.log("list workflow runs filters / truncation PASS");

// ---- list_workflow_runs: 検証と不正な応答 ----
await assert.rejects(() => toolListWorkflowRuns(env, { repo: "the9ball/.dotfiles", limit: 0 }), /limit must be/);
await assert.rejects(() => toolListWorkflowRuns(env, { repo: "the9ball/.dotfiles", limit: 101 }), /limit must be/);
await assert.rejects(() => toolListWorkflowRuns(env, { repo: "the9ball/.dotfiles", status: "Bad Status!" }), /status must be/);
await assert.rejects(() => toolListWorkflowRuns(env, { repo: "the9ball/.dotfiles", branch: "nototal" }), /did not confirm the total number of workflow runs/);
await assert.rejects(() => toolListWorkflowRuns(env, { repo: "the9ball/.dotfiles", branch: "badentry" }), /did not confirm the workflow run/);
console.log("list workflow runs validation PASS");

// ---- get_workflow_run: 正常系 (ジョブとステップの要約) ----
const runDetail = await toolGetWorkflowRun(envAudit, { repo: "the9ball/.dotfiles", run_id: 555 });
assert.equal(runDetail.run.id, 555);
assert.equal(runDetail.run.conclusion, "failure");
assert.equal(runDetail.jobs.length, 1);
assert.equal(runDetail.jobs[0].id, 777);
assert.equal(runDetail.jobs[0].steps.length, 2);
assert.equal(runDetail.jobs[0].steps[1].conclusion, "failure");
assert.equal(runDetail.jobs_total_count, 1);
assert.equal(runDetail.jobs_truncated, false);
console.log("get workflow run PASS");

// ---- get_workflow_run: ジョブの切り詰め明示と不正な応答 ----
const manyJobs = await toolGetWorkflowRun(env, { repo: "the9ball/.dotfiles", run_id: 558 });
assert.equal(manyJobs.jobs_total_count, 150);
assert.equal(manyJobs.jobs_truncated, true);
await assert.rejects(() => toolGetWorkflowRun(env, { repo: "the9ball/.dotfiles", run_id: 556 }), /did not confirm the requested repository/);
await assert.rejects(() => toolGetWorkflowRun(env, { repo: "the9ball/.dotfiles", run_id: 559 }), /invalid job entry/);
await assert.rejects(() => toolGetWorkflowRun(env, { repo: "the9ball/.dotfiles", run_id: 404 }), /failed: 404/);
await assert.rejects(() => toolGetWorkflowRun(env, { repo: "the9ball/.dotfiles", run_id: 0 }), /run_id must be/);
console.log("get workflow run truncation / malformed PASS");

// ---- get_workflow_job_log: リダイレクト追随で取得する ----
resetCalls();
const jobLog = await toolGetWorkflowJobLog(envAudit, { repo: "the9ball/.dotfiles", job_id: 777 });
assert.equal(jobLog.log, LOG_SMALL);
assert.equal(jobLog.log_truncated, false);
assert.equal(jobLog.total_bytes, Buffer.byteLength(LOG_SMALL));
assert.equal(jobLog.run_id, 555);
const apiCall = calls.find((c) => c.url.endsWith("/actions/jobs/777/logs"));
assert.equal(apiCall.opts.redirect, "manual");
assert.ok(apiCall.opts.headers.Authorization.startsWith("Bearer "), "API request carries the credential");
const downloadCall = calls.find((c) => c.url === LOG_URL);
assert.ok(downloadCall, "signed URL was fetched");
assert.ok(!downloadCall.opts.headers || !downloadCall.opts.headers.Authorization, "credential is not sent to the download host");
console.log("get workflow job log redirect PASS");

// ---- get_workflow_job_log: リダイレクトなしの 200 でも取得できる ----
const directLog = await toolGetWorkflowJobLog(env, { repo: "the9ball/.dotfiles", job_id: 780 });
assert.equal(directLog.log, LOG_SMALL);
console.log("get workflow job log direct PASS");

// ---- get_workflow_job_log: 上限超過は末尾側を行境界で返す ----
const bigLog = await toolGetWorkflowJobLog(env, { repo: "the9ball/.dotfiles", job_id: 779 });
assert.equal(bigLog.log_truncated, true);
assert.equal(bigLog.total_bytes, Buffer.byteLength(LOG_BIG));
assert.ok(bigLog.returned_bytes <= 256 * 1024);
assert.ok(bigLog.log.endsWith("FINAL ERROR LINE"));
assert.equal(bigLog.log.split("\n")[0], "a".repeat(99), "tail starts at a line boundary");
console.log("get workflow job log tail truncation PASS");

// ---- get_workflow_job_log: バイナリは内容を返さない ----
const binLog = await toolGetWorkflowJobLog(env, { repo: "the9ball/.dotfiles", job_id: 778 });
assert.equal(binLog.log, null);
assert.equal(binLog.binary, true);
assert.match(binLog.log_omitted_reason, /binary/);
console.log("get workflow job log binary PASS");

// ---- get_workflow_job_log: ダウンロード先の再リダイレクトは追わない ----
await assert.rejects(() => toolGetWorkflowJobLog(env, { repo: "the9ball/.dotfiles", job_id: 784 }), /redirected again/);
console.log("get workflow job log re-redirect PASS");

// ---- get_workflow_job_log: 非 UTF-8 は理由を付けて内容を返さない ----
const utf8Log = await toolGetWorkflowJobLog(env, { repo: "the9ball/.dotfiles", job_id: 785 });
assert.equal(utf8Log.log, null);
assert.equal(utf8Log.binary, undefined);
assert.match(utf8Log.log_omitted_reason, /not valid UTF-8/);
console.log("get workflow job log non-utf8 PASS");

// ---- get_workflow_job_log: ストリーミング経路でも取得できる ----
const streamLog = await toolGetWorkflowJobLog(env, { repo: "the9ball/.dotfiles", job_id: 786 });
assert.equal(streamLog.log, LOG_STREAM_TEXT);
assert.equal(streamLog.log_truncated, false);
assert.equal(streamLog.total_bytes, enc(LOG_STREAM_TEXT).length);
console.log("get workflow job log streaming PASS");

// ---- get_workflow_job_log: 末尾の先頭 LF 直後の不正バイトは内容を返さない ----
const afterLfLog = await toolGetWorkflowJobLog(env, { repo: "the9ball/.dotfiles", job_id: 787 });
assert.equal(afterLfLog.log, null);
assert.equal(afterLfLog.binary, undefined);
assert.match(afterLfLog.log_omitted_reason, /not valid UTF-8/);
console.log("get workflow job log invalid byte after retained LF PASS");

// ---- get_workflow_job_log: 末尾ウィンドウより前の不正バイトも全量検証で検出する ----
const earlyInvalidLog = await toolGetWorkflowJobLog(env, { repo: "the9ball/.dotfiles", job_id: 788 });
assert.equal(earlyInvalidLog.log, null);
assert.equal(earlyInvalidLog.binary, undefined);
assert.match(earlyInvalidLog.log_omitted_reason, /not valid UTF-8/);
console.log("get workflow job log early invalid byte PASS");

// ---- get_workflow_job_log: 末尾ウィンドウより前の NUL もバイナリとして検出する ----
const earlyNulLog = await toolGetWorkflowJobLog(env, { repo: "the9ball/.dotfiles", job_id: 789 });
assert.equal(earlyNulLog.log, null);
assert.equal(earlyNulLog.binary, true);
assert.match(earlyNulLog.log_omitted_reason, /binary/);
console.log("get workflow job log early NUL PASS");

// ---- get_workflow_job_log: 切り出し位置で分割されたマルチバイト文字を正しく返す ----
const multibyteLog = await toolGetWorkflowJobLog(env, { repo: "the9ball/.dotfiles", job_id: 790 });
assert.equal(multibyteLog.log_truncated, true);
assert.equal(multibyteLog.total_bytes, LOG_MULTIBYTE_TAIL.length);
assert.ok(multibyteLog.returned_bytes <= 256 * 1024);
assert.equal(multibyteLog.returned_bytes, multibyteLog.log.length * 3, "returned tail is a whole number of 3-byte characters");
assert.ok(multibyteLog.log.length > 80000);
assert.ok([...multibyteLog.log].every((c) => c === "あ"), "tail decodes to whole characters only");
console.log("get workflow job log multibyte split PASS");


// ---- get_workflow_job_log: 陰性ケース ----
await assert.rejects(() => toolGetWorkflowJobLog(env, { repo: "the9ball/.dotfiles", job_id: 781 }), /was not https/);
await assert.rejects(() => toolGetWorkflowJobLog(env, { repo: "the9ball/.dotfiles", job_id: 782 }), /failed: 403/);
await assert.rejects(() => toolGetWorkflowJobLog(env, { repo: "the9ball/.dotfiles", job_id: 783 }), /did not confirm the requested job/);
await assert.rejects(() => toolGetWorkflowJobLog(env, { repo: "the9ball/.dotfiles", job_id: 404 }), /failed: 404/);
await assert.rejects(() => toolGetWorkflowJobLog(env, { repo: "the9ball/.dotfiles", job_id: -1 }), /job_id must be/);
console.log("get workflow job log negative PASS");

// ---- installation: 全ツールで対象外リポジトリを拒否する ----
await assert.rejects(() => toolListWorkflowRuns(env, { repo: "the9ball/sandbox" }), /installation/);
await assert.rejects(() => toolGetWorkflowRun(env, { repo: "the9ball/sandbox", run_id: 555 }), /installation/);
await assert.rejects(() => toolGetWorkflowJobLog(env, { repo: "the9ball/sandbox", job_id: 777 }), /installation/);
console.log("actions tools installation PASS");

// ---- 読み取り専用であること: 認証以外の呼び出しはすべて GET で、監査ログも書かない ----
assert.ok(allCalls.length > 0);
for (const c of allCalls) {
  if (c.url.includes("/access_tokens")) continue;
  assert.equal(c.method, "GET", `actions tools must only GET: ${c.url}`);
}
assert.equal(auditPuts.length, 0);
console.log("actions tools are read-only (GET only, no audit) PASS");

// ---- handleMcp の分岐: 新ツールが実際に届く ----
const mcpReq = (msg) => ({ json: async () => msg });
const routed = await handleMcp(env, mcpReq({
  jsonrpc: "2.0", id: 1, method: "tools/call",
  params: { name: "github_list_workflow_runs", arguments: { repo: "the9ball/.dotfiles", limit: 2 } },
}));
assert.equal(routed.result.isError, undefined);
assert.equal(JSON.parse(routed.result.content[0].text).total_count, 5);
const routedLog = await handleMcp(env, mcpReq({
  jsonrpc: "2.0", id: 2, method: "tools/call",
  params: { name: "github_get_workflow_job_log", arguments: { repo: "the9ball/.dotfiles", job_id: 777 } },
}));
assert.equal(routedLog.result.isError, undefined);
assert.equal(JSON.parse(routedLog.result.content[0].text).log, LOG_SMALL);
console.log("handleMcp route PASS");

console.log("actions-tools test PASS (all)");
