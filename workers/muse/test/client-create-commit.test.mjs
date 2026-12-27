// client/create-commit.mjs のテスト。合成データ (一時 git リポジトリ) で
// 境界を検証する。送信内容は固定したローカルコミットの git オブジェクト
// から導かれること、基点がずれたら送信前に停止すること、モード変更や
// 通常ファイル以外は対象外として停止することを確認する。
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, chmodSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert";

const CLIENT = new URL("../client/create-commit.mjs", import.meta.url).pathname;
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
};
function git(dir, ...args) {
  return execFileSync("git", args, { cwd: dir, env: gitEnv, encoding: "utf8" }).trim();
}
function makeRepo() {
  const d = mkdtempSync(join(tmpdir(), "poster-client-test-"));
  git(d, "init", "-q", "-b", "main");
  return d;
}
function commitAll(dir, message) {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}
const BASE_JOB = {
  repo: "example/no-such-repo",
  branch: "feat-x",
  message_headline: "test commit",
  task_id: "TASK-TEST",
  implemented_by: "Muse <111+Muse@users.noreply.github.com>",
  involved_ais: ["Muse <111+Muse@users.noreply.github.com>"],
};
function clientArgs(dir, job, dryRun) {
  const jobPath = join(dir, "job.json");
  writeFileSync(jobPath, JSON.stringify(job));
  const args = [CLIENT, "--dir", dir, "--job", jobPath];
  if (dryRun) args.push("--dry-run");
  return args;
}
function runClient(dir, job, { dryRun = true, env = {} } = {}) {
  return spawnSync(process.execPath, clientArgs(dir, job, dryRun), { encoding: "utf8", env: { ...process.env, ...env } });
}
// スタブサーバを使うシナリオでは、親プロセスのイベントループを止めないよう
// 非同期に実行する (spawnSync だとサーバが応答できずデッドロックする)。
function runClientAsync(dir, job, { dryRun = false, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, clientArgs(dir, job, dryRun), { env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("error", reject);
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

// ---- 正常系 (dry-run): 内容はコミットの blob から来て、作業ツリーに影響されない ----
const dir = makeRepo();
writeFileSync(join(dir, "a.txt"), "hello\n");
const base = commitAll(dir, "base");
writeFileSync(join(dir, "a.txt"), "hello v2\n");
writeFileSync(join(dir, "b.txt"), "new file\n");
const child = commitAll(dir, "child");
writeFileSync(join(dir, "a.txt"), "dirty working tree\n"); // コミット後に作業ツリーを汚す
{
  const r = runClient(dir, { ...BASE_JOB, commit: child, expected_base_oid: base });
  assert.equal(r.status, 0, r.stderr);
  const committed = createHash("sha256").update(Buffer.from("hello v2\n")).digest("hex").slice(0, 12);
  assert.ok(r.stdout.includes(`add: a.txt (9 bytes, sha256 ${committed}`), r.stdout);
  assert.ok(r.stdout.includes("add: b.txt"), r.stdout);
  assert.ok(r.stdout.includes(`expected_head_oid: ${base}`), r.stdout);
  assert.ok(r.stdout.includes("dry-run: nothing was sent"));
  console.log("client dry-run from commit PASS");
}

// ---- 削除はパスだけが送られる ----
{
  const d = makeRepo();
  writeFileSync(join(d, "del.txt"), "gone\n");
  writeFileSync(join(d, "keep.txt"), "stay\n");
  const b = commitAll(d, "base");
  rmSync(join(d, "del.txt"));
  const c = commitAll(d, "remove del.txt");
  const r = runClient(d, { ...BASE_JOB, commit: c, expected_base_oid: b });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("delete: del.txt"), r.stdout);
  console.log("client deletion PASS");
}

// ---- 基点の不一致: 親が expected_base_oid と違うコミットは送信しない ----
{
  const r = runClient(dir, { ...BASE_JOB, commit: child, expected_base_oid: "f".repeat(40) });
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes("does not match"), r.stderr);
  // 存在しないコミットも止まる
  const r2 = runClient(dir, { ...BASE_JOB, commit: "e".repeat(40), expected_base_oid: base });
  assert.notEqual(r2.status, 0);
  console.log("client base mismatch PASS");
}

// ---- ".." 等のセグメントを含むブランチ名は送信前に止まる ----
// (".." はエンコードで変化せず、URL の正規化でブランチ以外の参照や
// 許可リスト外のリポジトリへ抜けられるため、Worker 側と揃えて拒否する)
{
  const r = runClient(dir, { ...BASE_JOB, branch: "../tags/v1", commit: child, expected_base_oid: base });
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes("unqualified branch name"), r.stderr);
  const r2 = runClient(dir, { ...BASE_JOB, branch: "a//b", commit: child, expected_base_oid: base });
  assert.notEqual(r2.status, 0);
  assert.ok(r2.stderr.includes("unqualified branch name"), r2.stderr);
  console.log("client branch name rejection PASS");
}

// ---- UTF-8 として不正なファイル名は、別の名前で送らず送信前に止める ----
{
  // 日本語など、正しい UTF-8 の名前は従来どおり通る
  const d = makeRepo();
  writeFileSync(join(d, "a.txt"), "base\n");
  const b = commitAll(d, "base");
  writeFileSync(join(d, "日本語.txt"), "jp\n");
  const c = commitAll(d, "add japanese-named file");
  const r = runClient(d, { ...BASE_JOB, commit: c, expected_base_oid: b });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("add: 日本語.txt"), r.stdout);

  // 不正なバイト列 (0xff) を含む名前は、文字列変換で置換文字に化けて
  // 別の名前になるため、送信前に止める
  const d2 = makeRepo();
  writeFileSync(join(d2, "a.txt"), "base\n");
  const b2 = commitAll(d2, "base");
  const badPath = Buffer.concat([Buffer.from(`${d2}/bad`), Buffer.from([0xff]), Buffer.from(".txt")]);
  writeFileSync(badPath, "bad name\n");
  const c2 = commitAll(d2, "add invalid-utf8-named file");
  const r2 = runClient(d2, { ...BASE_JOB, commit: c2, expected_base_oid: b2 });
  assert.notEqual(r2.status, 0);
  assert.ok(r2.stderr.includes("file names must be valid UTF-8"), r2.stderr);
  console.log("client invalid UTF-8 filename rejection PASS");
}

// ---- マージコミット (親が 2 つ) は対象外 ----
{
  const d = makeRepo();
  writeFileSync(join(d, "a.txt"), "base\n");
  const b = commitAll(d, "base");
  git(d, "checkout", "-q", "-b", "side");
  writeFileSync(join(d, "s.txt"), "side\n");
  commitAll(d, "side");
  git(d, "checkout", "-q", "main");
  writeFileSync(join(d, "m.txt"), "main\n");
  commitAll(d, "main");
  git(d, "merge", "-q", "--no-ff", "-m", "merge", "side");
  const merge = git(d, "rev-parse", "HEAD");
  const r = runClient(d, { ...BASE_JOB, commit: merge, expected_base_oid: b });
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes("exactly one parent"), r.stderr);
  console.log("client merge commit rejection PASS");
}

// ---- 実行ファイルの追加と、モード変更 (付け外しの両方) は対象外 ----
{
  const d = makeRepo();
  writeFileSync(join(d, "a.txt"), "base\n");
  const b = commitAll(d, "base");
  writeFileSync(join(d, "run.sh"), "#!/bin/sh\n");
  chmodSync(join(d, "run.sh"), 0o755);
  const c = commitAll(d, "add script");
  const r = runClient(d, { ...BASE_JOB, commit: c, expected_base_oid: b });
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes("only regular files"), r.stderr);

  const d2 = makeRepo();
  writeFileSync(join(d2, "run.sh"), "#!/bin/sh\n");
  chmodSync(join(d2, "run.sh"), 0o755);
  const b2 = commitAll(d2, "base with script");
  chmodSync(join(d2, "run.sh"), 0o644);
  const c2 = commitAll(d2, "drop exec bit");
  const r2 = runClient(d2, { ...BASE_JOB, commit: c2, expected_base_oid: b2 });
  assert.notEqual(r2.status, 0);
  assert.ok(r2.stderr.includes("mode change"), r2.stderr);

  const d3 = makeRepo();
  writeFileSync(join(d3, "a.txt"), "base\n");
  const b3 = commitAll(d3, "base");
  symlinkSync("a.txt", join(d3, "link.txt"));
  const c3 = commitAll(d3, "add symlink");
  const r3 = runClient(d3, { ...BASE_JOB, commit: c3, expected_base_oid: b3 });
  assert.notEqual(r3.status, 0);
  assert.ok(r3.stderr.includes("only regular files"), r3.stderr);
  console.log("client mode and symlink rejection PASS");
}

// ---- 実送信 (スタブサーバ): 基点・内容がジョブの指定どおりに送られる ----
async function startStub({ remoteSha, mcpStatus = 200, mcpMode = "ok" }) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ url: req.url, body });
      if (req.url.startsWith("/repos/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ object: { sha: remoteSha } }));
      } else if (req.url === "/mcp") {
        if (mcpStatus !== 200) {
          res.writeHead(mcpStatus, { "Content-Type": "text/plain" });
          res.end("stub failure");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        // 成功応答は Worker の返却形 ({ oid, url, branch } の JSON) を模す
        if (mcpMode === "ok") {
          let branch = null;
          try { branch = JSON.parse(body).params.arguments.branch; } catch { branch = null; }
          const created = { oid: "f".repeat(40), url: "https://example.invalid/commit/fff", branch };
          res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(created) }] } }));
        } else if (mcpMode === "no-content") {
          // HTTP 成功だが tool の結果 (content) が欠けている応答
          res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
        } else if (mcpMode === "bad-oid") {
          // content はあるが、作成結果の OID の形式が不正な応答
          const created = { oid: "not-an-oid", url: "https://example.invalid", branch: "feat-x" };
          res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(created) }] } }));
        } else if (mcpMode === "tool-error") {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "some tool error" }], isError: true } }));
        } else {
          res.end("{}");
        }
      } else {
        res.writeHead(404);
        res.end("{}");
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, requests, port: server.address().port };
}
function stubEnv(port) {
  return {
    GITHUB_API_URL: `http://127.0.0.1:${port}`,
    POSTER_MCP_URL: `http://127.0.0.1:${port}/mcp`,
    POSTER_AGENT_TOKEN: "test-token",
  };
}
{
  const { server, requests, port } = await startStub({ remoteSha: base });
  try {
    const r = await runClientAsync(dir, { ...BASE_JOB, commit: child, expected_base_oid: base }, { env: stubEnv(port) });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("created:"), r.stdout);
    const mcp = requests.find((q) => q.url === "/mcp");
    assert.ok(mcp, "MCP endpoint was called");
    const args = JSON.parse(mcp.body).params.arguments;
    assert.equal(args.expected_head_oid, base);
    const aTxt = args.additions.find((a) => a.path === "a.txt");
    assert.equal(Buffer.from(aTxt.contents, "base64").toString("utf8"), "hello v2\n");
    assert.ok(args.additions.some((a) => a.path === "b.txt"));
    assert.deepEqual(args.deletions, []);
  } finally {
    server.close();
  }
  console.log("client send via stub PASS");
}

// ---- # を含むブランチ名は URL エンコードして先端を引く ----
{
  const { server, requests, port } = await startStub({ remoteSha: base });
  try {
    const r = await runClientAsync(dir, { ...BASE_JOB, branch: "feat#x", commit: child, expected_base_oid: base }, { env: stubEnv(port) });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("created:"), r.stdout);
    const refReq = requests.find((q) => q.url.startsWith("/repos/"));
    assert.ok(refReq, "ref lookup was called");
    assert.ok(refReq.url.includes("/git/ref/heads/feat%23x"), refReq.url);
  } finally {
    server.close();
  }
  console.log("client encoded branch lookup PASS");
}

// ---- リモート先端が基点と違う場合は、MCP を呼ぶ前に止まる ----
{
  const { server, requests, port } = await startStub({ remoteSha: child });
  try {
    const r = await runClientAsync(dir, { ...BASE_JOB, commit: child, expected_base_oid: base }, { env: stubEnv(port) });
    assert.notEqual(r.status, 0);
    assert.ok(r.stderr.includes("does not match"), r.stderr);
    assert.ok(!requests.some((q) => q.url === "/mcp"), "MCP must not be called");
  } finally {
    server.close();
  }
  console.log("client remote head mismatch PASS");
}

// ---- MCP の 5xx は結果不明として扱う ----
{
  const { server, port } = await startStub({ remoteSha: base, mcpStatus: 502 });
  try {
    const r = await runClientAsync(dir, { ...BASE_JOB, commit: child, expected_base_oid: base }, { env: stubEnv(port) });
    assert.notEqual(r.status, 0);
    assert.ok(r.stderr.includes("check before retrying"), r.stderr);
  } finally {
    server.close();
  }
  console.log("client unknown outcome PASS");
}

// ---- HTTP 成功でも、結果が欠けた応答は成功扱いにせず結果不明とする ----
{
  const { server, port } = await startStub({ remoteSha: base, mcpMode: "no-content" });
  try {
    const r = await runClientAsync(dir, { ...BASE_JOB, commit: child, expected_base_oid: base }, { env: stubEnv(port) });
    assert.notEqual(r.status, 0);
    assert.ok(r.stderr.includes("outcome is unknown"), r.stderr);
    assert.ok(r.stderr.includes("check before retrying"), r.stderr);
    assert.ok(!r.stdout.includes("created:"), r.stdout);
  } finally {
    server.close();
  }
  console.log("client missing result is unknown outcome PASS");
}

// ---- 作成結果の OID の形式が不正な応答も結果不明とする ----
{
  const { server, port } = await startStub({ remoteSha: base, mcpMode: "bad-oid" });
  try {
    const r = await runClientAsync(dir, { ...BASE_JOB, commit: child, expected_base_oid: base }, { env: stubEnv(port) });
    assert.notEqual(r.status, 0);
    assert.ok(r.stderr.includes("outcome is unknown"), r.stderr);
    assert.ok(r.stderr.includes("check before retrying"), r.stderr);
    assert.ok(!r.stdout.includes("created:"), r.stdout);
  } finally {
    server.close();
  }
  console.log("client malformed result is unknown outcome PASS");
}

// ---- isError の応答は従来どおり tool 側のエラーとして扱う (結果不明にしない) ----
{
  const { server, port } = await startStub({ remoteSha: base, mcpMode: "tool-error" });
  try {
    const r = await runClientAsync(dir, { ...BASE_JOB, commit: child, expected_base_oid: base }, { env: stubEnv(port) });
    assert.notEqual(r.status, 0);
    assert.ok(r.stderr.includes("github_create_commit failed: some tool error"), r.stderr);
    assert.ok(!r.stderr.includes("outcome is unknown"), r.stderr);
  } finally {
    server.close();
  }
  console.log("client isError handling PASS");
}

// ---- 置換参照 (git replace) があっても、固定 OID の読み出しは置換前のオブジェクトで行う ----
{
  const d = makeRepo();
  writeFileSync(join(d, "a.txt"), "base\n");
  const b = commitAll(d, "base");
  writeFileSync(join(d, "a.txt"), "v2\n");
  const c = commitAll(d, "child");
  git(d, "replace", c, b); // child を base で置換する参照を作る
  const r = runClient(d, { ...BASE_JOB, commit: c, expected_base_oid: b });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("add: a.txt"), r.stdout);
  assert.ok(r.stdout.includes("dry-run: nothing was sent"));
  console.log("client replace refs ignored PASS");
}

console.log("client-create-commit test PASS (all)");
