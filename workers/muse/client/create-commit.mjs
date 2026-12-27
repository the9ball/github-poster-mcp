#!/usr/bin/env node
// github_create_commit のクライアント側スクリプト (依存なし、Node 組み込みのみ)。
//
// 送信する内容は、作業ツリーではなく「固定したローカルコミット」の git
// オブジェクトから読む。レビューされたコミットと送信内容がずれる余地を
// なくすためで、ファイルのバイト列は blob から直接取り出す。AI がファイル
// 内容を引数へ書き写す方式は採らない (写し間違いを防ぐため)。作業ツリーを
// 一切読まないので、親ディレクトリのシンボリックリンク経由の外部読み取りや
// .git 領域の読み取りは構造上起きない。
//
// 使い方:
//   POSTER_MCP_URL=<Worker の /mcp URL> POSTER_AGENT_TOKEN=<トークン> \
//     node create-commit.mjs --dir <チェックアウトのパス> --job <ジョブ JSON のパス> [--dry-run]
//
// ジョブ JSON の形:
//   {
//     "repo": "owner/name", "branch": "作業ブランチ",
//     "commit": "<送信するローカルコミットの OID>",
//     "expected_base_oid": "<そのコミットの親であるべきリモート基点の OID>",
//     "message_headline": "...", "message_body": "... (任意)",
//     "task_id": "...", "implemented_by": "名前 <メール>",
//     "involved_ais": ["名前 <メール>", ...]
//   }
//
// 前提チェック (1 つでも外れたら送信せず停止する):
// - ローカルコミットの親はちょうど 1 つで、expected_base_oid と一致すること
//   (ルートコミットやマージコミットは対象外)。
// - リモートブランチの現在の先端が expected_base_oid と一致すること
//   (expected_head_oid としてそのまま使う。先端が動いていたら送らない)。
// - 変更はそのコミットと親の tree の差分から導く。モードは tree 同士で比較
//   し、通常ファイル (100644) 以外の追加・変更と、モードの変更 (実行ビットの
//   付け外しを含む) は対象外として停止する。削除はパスだけを送る。
// - 1 ファイルの上限は Worker 側と同じデコード後 1 MiB。
//
// 秘密は環境変数でのみ受け取り、引数やコードには残さない
// (プライベートリポジトリの先端取得には GITHUB_TOKEN も使える。
// GitHub API の向き先は GITHUB_API_URL で差し替え可能)。
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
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
for (const k of ["repo", "branch", "commit", "expected_base_oid", "message_headline", "task_id", "implemented_by", "involved_ais"]) {
  if (!job[k]) fail(`job.${k} is required`);
}
if (!Array.isArray(job.involved_ais) || job.involved_ais.length === 0) fail("job.involved_ais must be a non-empty array");
// ブランチ名の検証は Worker 側 (requireBranchName) と揃える。空セグメントと
// "." / ".." セグメントは受け付けない。".." はパーセントエンコードでは
// 変化しないため、そのまま URL に埋めると正規化で上の階層へ移動し、
// ブランチ以外の参照や許可リスト外のリポジトリを見てしまう。
if (typeof job.branch !== "string" || job.branch.length > 255 || /\s/.test(job.branch) || job.branch.startsWith("refs/") ||
    job.branch.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
  fail("job.branch must be an unqualified branch name without whitespace (1..255 chars)");
}
const OID_RE = /^[0-9a-fA-F]{40}$/;
if (!OID_RE.test(job.commit)) fail("job.commit must be a 40-char hex commit OID");
if (!OID_RE.test(job.expected_base_oid)) fail("job.expected_base_oid must be a 40-char hex commit OID");
const commitOid = job.commit.toLowerCase();
const baseOid = job.expected_base_oid.toLowerCase();
if (commitOid === baseOid) fail("job.commit must differ from job.expected_base_oid");

// ---- git オブジェクトの読み取り (シェルを介さず引数配列で実行する) ----
// --no-replace-objects: 置換参照 (git replace) がある環境でも、指定した
// OID のオブジェクトそのものを読む (置換先の内容を送らないため)。
function git(args, opts = {}) {
  try {
    return execFileSync("git", ["--no-replace-objects", ...args], { cwd: dir, maxBuffer: 64 * 1024 * 1024, ...opts });
  } catch (e) {
    fail(`git ${args[0]} failed: ${(e.stderr || e.message || "").toString().trim()}`);
  }
}
function gitText(args) {
  return git(args, { encoding: "utf8" }).trim();
}

// ローカルコミットが実在し、その親がちょうど expected_base_oid であること
if (gitText(["cat-file", "-t", commitOid]) !== "commit") fail(`job.commit is not a commit object in this checkout: ${commitOid}`);
const parentLine = gitText(["rev-list", "--parents", "-n", "1", commitOid]).split(/\s+/);
if (parentLine.length !== 2) fail("job.commit must have exactly one parent (root and merge commits are out of scope)");
if (parentLine[1].toLowerCase() !== baseOid) {
  fail(`the parent of job.commit is ${parentLine[1]}, which does not match job.expected_base_oid ${baseOid}; refusing to send`);
}

// ---- 変更の導出: 親とコミットの tree の差分だけを送る ----
const MAX_FILE_BYTES = 1024 * 1024;
const diffBytes = git(["diff-tree", "-r", "--no-renames", "--no-commit-id", "-z", baseOid, commitOid]);
// ファイル名が UTF-8 として不正だと、文字列への変換で置換文字に化けて
// 別の名前で送られてしまう。変換して元に戻らない場合は送信前に止める。
const diffOut = diffBytes.toString("utf8");
if (!Buffer.from(diffOut, "utf8").equals(diffBytes)) fail("file names must be valid UTF-8");
const tokens = diffOut.split("\0");
const additions = [];
const deletions = [];
for (let i = 0; i + 1 < tokens.length; i += 2) {
  const header = tokens[i];
  const path = tokens[i + 1];
  if (!header) continue;
  const m = header.match(/^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([A-Z])$/);
  if (!m) fail(`unexpected diff-tree output: ${header}`);
  const [, oldMode, newMode, , newSha, status] = m;
  if (!path || path.startsWith("/") || path.split("/").some((seg) => seg === "" || seg === "..")) {
    fail(`unsafe path in commit diff: ${path}`);
  }
  if (status === "D") {
    deletions.push(path);
    continue;
  }
  if (status !== "A" && status !== "M" && status !== "T") fail(`unsupported change type ${status} for ${path}`);
  // モードの変更 (実行ビットの付け外しを含む) と、通常ファイル以外の追加・
  // 変更 (実行ファイル・シンボリックリンク・サブモジュール) は対象外。
  if (status !== "A" && oldMode !== newMode) {
    fail(`mode change (${oldMode} -> ${newMode}) is out of scope for this tool: ${path}`);
  }
  if (newMode !== "100644") {
    fail(`only regular files (100644) are supported; ${path} has mode ${newMode} (executables, symlinks and submodules are out of scope)`);
  }
  const bytes = git(["cat-file", "blob", newSha]);
  if (bytes.length > MAX_FILE_BYTES) fail(`file exceeds the per-file limit of ${MAX_FILE_BYTES} bytes: ${path}`);
  additions.push({ path, contents: bytes.toString("base64"), bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
}
if (additions.length === 0 && deletions.length === 0) fail("job.commit has no changes relative to job.expected_base_oid");

// ---- リモート基点の照合: ブランチの現在の先端が expected_base_oid のままか ----
const apiBase = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
const ghHeaders = { Accept: "application/vnd.github+json", "User-Agent": "github-poster-client" };
if (process.env.GITHUB_TOKEN) ghHeaders.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
let remoteHead = null;
try {
  // ブランチ名は URL のパスに埋めるため、セグメントごとにエンコードする
  // (# や % を含む名前をそのまま入れると、別のブランチを参照してしまう)。
  const encodedBranch = job.branch.split("/").map(encodeURIComponent).join("/");
  const res = await fetch(`${apiBase}/repos/${job.repo}/git/ref/heads/${encodedBranch}`, { headers: ghHeaders });
  if (res.ok) {
    const d = await res.json();
    if (d && d.object && typeof d.object.sha === "string") remoteHead = d.object.sha.toLowerCase();
  }
} catch {
  // 取得できない場合は下で扱う
}
if (remoteHead !== null && remoteHead !== baseOid) {
  fail(`the remote head of ${job.branch} is ${remoteHead}, which does not match job.expected_base_oid ${baseOid}; refusing to send`);
}
if (remoteHead === null && !dryRun) {
  fail(`could not resolve the current head of branch ${job.branch} in ${job.repo} (the branch must already exist; set GITHUB_TOKEN for private repositories)`);
}

// ---- 要約表示 (dry-run ではここまで) ----
console.log(`repo: ${job.repo}`);
console.log(`branch: ${job.branch}`);
console.log(`commit: ${commitOid}`);
console.log(`expected_head_oid: ${baseOid}${remoteHead === null ? " (remote head unresolved)" : ""}`);
console.log(`message_headline: ${job.message_headline}`);
console.log(`task_id: ${job.task_id}`);
for (const a of additions) console.log(`add: ${a.path} (${a.bytes} bytes, sha256 ${a.sha256.slice(0, 12)}…)`);
for (const p of deletions) console.log(`delete: ${p}`);
if (dryRun) {
  console.log("dry-run: nothing was sent");
  process.exit(0);
}

// ---- MCP tools/call で github_create_commit を呼ぶ ----
// 送信後の通信・読取の失敗や 5xx は、作成されたかどうか分からない
// 「結果不明」として扱い、再試行前に実結果の確認を促す (Worker 側と揃える)。
const mcpUrl = process.env.POSTER_MCP_URL;
const agentToken = process.env.POSTER_AGENT_TOKEN;
if (!mcpUrl) fail("POSTER_MCP_URL is required");
if (!agentToken) fail("POSTER_AGENT_TOKEN is required");
const toolArgs = {
  repo: job.repo,
  branch: job.branch,
  message_headline: job.message_headline,
  expected_head_oid: baseOid,
  additions: additions.map(({ path, contents }) => ({ path, contents })),
  deletions,
  task_id: job.task_id,
  implemented_by: job.implemented_by,
  involved_ais: job.involved_ais,
};
if (job.message_body) toolArgs.message_body = job.message_body;

let res, rpc;
try {
  res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${agentToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "github-poster-mcp-client/0.1",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "github_create_commit", arguments: toolArgs } }),
  });
  rpc = await res.json();
} catch (e) {
  fail(`poster MCP request: the request may have been sent but the outcome is unknown (${e.message}); the commit may already have been created, so check before retrying`);
}
if (!res.ok) {
  if (res.status >= 500) {
    fail(`poster MCP request failed: HTTP ${res.status}; the outcome is unknown and the commit may already have been created, so check before retrying`);
  }
  fail(`poster MCP request failed: HTTP ${res.status}`);
}
// 応答の形と中身を検証する。HTTP 成功でも、JSON-RPC の結果や tool の
// 内容が欠けていたり、作成結果の形 (Worker が返す { oid, url, branch }
// の JSON で、oid は 40 桁の 16 進文字列、branch は送信したブランチ) を
// していなければ、作成されたかどうか分からない「結果不明」として扱い、
// 成功扱いにはしない。isError の場合は従来どおり tool 側のエラーとして
// 扱う (検証エラー等の確定した失敗)。
const result = rpc && typeof rpc === "object" ? rpc.result : null;
const content = result && Array.isArray(result.content) ? result.content[0] : null;
if (!content || typeof content.text !== "string") {
  fail("github_create_commit: the outcome is unknown (the MCP response did not include a tool result); the commit may already have been created, so check before retrying");
}
if (result.isError) fail(`github_create_commit failed: ${content.text}`);
let created = null;
try { created = JSON.parse(content.text); } catch { created = null; }
if (!created || typeof created !== "object" || typeof created.oid !== "string" || !OID_RE.test(created.oid) || created.branch !== job.branch) {
  fail("github_create_commit: the outcome is unknown (the tool result did not include a valid commit oid for this branch); the commit may already have been created, so check before retrying");
}
console.log(`created: ${created.oid}${typeof created.url === "string" ? ` ${created.url}` : ""}`);
