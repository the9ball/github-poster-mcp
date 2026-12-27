#!/usr/bin/env node
// github_create_commit のクライアント側スクリプト (依存なし、Node 組み込みのみ)。
//
// ファイルの内容はローカルのチェックアウトから直接読み取って Base64 化し、
// MCP 経由で poster の github_create_commit を呼ぶ。AI がファイル内容を
// 引数へ書き写す方式は採らない (写し間違いを防ぐため)。
//
// 使い方:
//   POSTER_MCP_URL=<Worker の /mcp URL> POSTER_AGENT_TOKEN=<トークン> \
//     node create-commit.mjs --dir <チェックアウトのパス> --job <ジョブ JSON のパス> [--dry-run]
//
// ジョブ JSON の形:
//   {
//     "repo": "owner/name", "branch": "作業ブランチ",
//     "message_headline": "...", "message_body": "... (任意)",
//     "task_id": "...", "implemented_by": "名前 <メール>",
//     "involved_ais": ["名前 <メール>", ...],
//     "additions": ["相対パス", ...], "deletions": ["相対パス", ...]
//   }
//
// expected_head_oid は GitHub API でブランチの現在の先端を取得して使う
// (プライベートリポジトリでは環境変数 GITHUB_TOKEN が必要。公開リポジトリは不要)。
// 秘密は環境変数でのみ受け取り、引数やコードには残さない。
import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

function fail(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

const argv = process.argv.slice(2);
function argValue(name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}
const dir = argValue("--dir");
const jobPath = argValue("--job");
const dryRun = argv.includes("--dry-run");
if (!dir) fail("--dir <checkout dir> is required");
if (!jobPath) fail("--job <job json path> is required");

let job;
try {
  job = JSON.parse(readFileSync(jobPath, "utf8"));
} catch (e) {
  fail(`cannot read job file: ${e.message}`);
}
for (const k of ["repo", "branch", "message_headline", "task_id", "implemented_by", "involved_ais"]) {
  if (!job[k]) fail(`job.${k} is required`);
}
if (!Array.isArray(job.involved_ais) || job.involved_ais.length === 0) fail("job.involved_ais must be a non-empty array");
const additionPaths = job.additions || [];
const deletionPaths = job.deletions || [];
if (!Array.isArray(additionPaths) || !Array.isArray(deletionPaths)) fail("job.additions / job.deletions must be arrays");
if (additionPaths.length === 0 && deletionPaths.length === 0) fail("job must list at least one addition or deletion");

// ---- additions: ディスクから実バイト列を読む。実行ビット付き・シンボリック
// リンク・存在しない path は、Worker 側のガードに頼らずここでも中止する ----
const additions = additionPaths.map((p) => {
  const full = join(dir, p);
  let st;
  try {
    st = lstatSync(full);
  } catch {
    fail(`addition path not found in the checkout: ${p}`);
  }
  if (st.isSymbolicLink()) fail(`addition path is a symbolic link (out of scope): ${p}`);
  if (!st.isFile()) fail(`addition path is not a regular file: ${p}`);
  if ((st.mode & 0o111) !== 0) fail(`addition path has an executable bit; mode changes are out of scope for this tool: ${p}`);
  const bytes = readFileSync(full);
  return { path: p, contents: bytes.toString("base64"), bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
});

// ---- expected_head_oid: ブランチの現在の先端を GitHub API で取得 ----
const ghHeaders = { Accept: "application/vnd.github+json", "User-Agent": "github-poster-client" };
if (process.env.GITHUB_TOKEN) ghHeaders.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
let expectedHeadOid = null;
try {
  const res = await fetch(`https://api.github.com/repos/${job.repo}/git/ref/heads/${job.branch}`, { headers: ghHeaders });
  if (res.ok) {
    const d = await res.json();
    if (d && d.object && typeof d.object.sha === "string") expectedHeadOid = d.object.sha;
  }
} catch {
  // 取得できない場合は下で扱う
}
if (!expectedHeadOid && !dryRun) {
  fail(`could not resolve the current head of branch ${job.branch} in ${job.repo} (the branch must already exist; set GITHUB_TOKEN for private repositories)`);
}

// ---- 要約表示 (dry-run ではここまで) ----
console.log(`repo: ${job.repo}`);
console.log(`branch: ${job.branch}`);
console.log(`expected_head_oid: ${expectedHeadOid || "(unresolved)"}`);
console.log(`message_headline: ${job.message_headline}`);
console.log(`task_id: ${job.task_id}`);
for (const a of additions) console.log(`add: ${a.path} (${a.bytes} bytes, sha256 ${a.sha256.slice(0, 12)}…)`);
for (const p of deletionPaths) console.log(`delete: ${p}`);
if (dryRun) {
  console.log("dry-run: nothing was sent");
  process.exit(0);
}

// ---- MCP tools/call で github_create_commit を呼ぶ ----
const mcpUrl = process.env.POSTER_MCP_URL;
const agentToken = process.env.POSTER_AGENT_TOKEN;
if (!mcpUrl) fail("POSTER_MCP_URL is required");
if (!agentToken) fail("POSTER_AGENT_TOKEN is required");
const toolArgs = {
  repo: job.repo,
  branch: job.branch,
  message_headline: job.message_headline,
  expected_head_oid: expectedHeadOid,
  additions: additions.map(({ path, contents }) => ({ path, contents })),
  deletions: deletionPaths,
  task_id: job.task_id,
  implemented_by: job.implemented_by,
  involved_ais: job.involved_ais,
};
if (job.message_body) toolArgs.message_body = job.message_body;

const res = await fetch(mcpUrl, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${agentToken}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "github-poster-mcp-client/0.1",
  },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "github_create_commit", arguments: toolArgs } }),
});
if (!res.ok) fail(`poster MCP request failed: HTTP ${res.status}`);
const rpc = await res.json();
const content = rpc && rpc.result && Array.isArray(rpc.result.content) ? rpc.result.content[0] : null;
if (!content) fail(`unexpected MCP response: ${JSON.stringify(rpc).slice(0, 300)}`);
if (rpc.result.isError) fail(`github_create_commit failed: ${content.text}`);
console.log(`created: ${content.text}`);
