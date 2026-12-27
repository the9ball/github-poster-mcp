import { generateKeyPairSync } from "node:crypto";
import assert from "node:assert";

// src/index.js からツール実装を取り出す (export していないため該当範囲を評価)
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = src.indexOf("const TOKEN_CACHE");
const end = src.indexOf("const DECLARATION_PROPERTIES");
assert.ok(start >= 0 && end > start, "extraction markers found");
const code = src.slice(start, end) +
  "\n;({ toolAddLabels, toolRemoveLabel, toolCreateLabel });";
const { toolAddLabels, toolRemoveLabel, toolCreateLabel } = eval(code);

// handleMcp の分岐テスト用に、末尾まで (TOOLS と handleMcp を含む) も取り出す
const mcpCode = src.slice(start).replace("export default {", "const __defaultExport = {") +
  "\n;({ handleMcp });";
const { handleMcp } = eval(mcpCode);

// ---- テスト用 env と fetch スタブ (対象の状態を保持する) ----
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  ALLOWED_REPOS: "the9ball/.dotfiles,the9ball/github-poster-mcp",
  GITHUB_APP_ID: "6405395",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
  GITHUB_INSTALLATION_ID: "12345",
  AGENT_NAME: "muse",
};

const LABEL_BUG = { id: 1, name: "bug", color: "d73a4a", description: "Something isn't working" };
const LABEL_WATCH = { id: 2, name: "muse-watch", color: "0e8a16", description: null };
const LABEL_ENH = { id: 3, name: "enhancement", color: "a2eeef", description: "New feature or request" };

const store = { issueLabels: [], repoLabels: {} };
let nextLabelId = 100;
function resetStore() {
  store.issueLabels = [{ ...LABEL_BUG }, { ...LABEL_WATCH }];
  store.repoLabels = {
    bug: { ...LABEL_BUG },
    "muse-watch": { ...LABEL_WATCH },
    enhancement: { ...LABEL_ENH },
  };
  nextLabelId = 100;
}
resetStore();

const calls = [];
let issueGetOverride = null;
let addLabelsOverride = null;
let removeLabelOverride = null;
let createLabelOverride = null;
function jsonResponse(status, obj) {
  return { ok: status >= 200 && status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}
globalThis.fetch = async (url, opts = {}) => {
  const method = opts.method || "GET";
  calls.push({ url, opts, method });
  if (url.includes("/access_tokens")) {
    return jsonResponse(201, { token: "test-token", expires_at: new Date(Date.now() + 3600e3).toISOString() });
  }
  if (url === "https://api.github.com/repos/the9ball/.dotfiles/issues/42" && method === "GET") {
    if (issueGetOverride) return issueGetOverride();
    return jsonResponse(200, {
      id: 4200, number: 42,
      html_url: "https://github.com/the9ball/.dotfiles/issues/42",
      labels: store.issueLabels.map((l) => ({ ...l })),
    });
  }
  if (url === "https://api.github.com/repos/the9ball/.dotfiles/issues/42/labels" && method === "POST") {
    if (addLabelsOverride) return addLabelsOverride(JSON.parse(opts.body));
    const requested = JSON.parse(opts.body).labels;
    // GitHub の挙動: 存在しないラベル名が 1 件でもあれば 422 で全体が失敗する
    if (requested.some((n) => !store.repoLabels[n.toLowerCase()])) {
      return jsonResponse(422, { message: "Validation Failed: label does not exist" });
    }
    for (const n of requested) {
      const found = store.repoLabels[n.toLowerCase()];
      if (!store.issueLabels.some((l) => l.name.toLowerCase() === found.name.toLowerCase())) {
        store.issueLabels.push({ ...found });
      }
    }
    return jsonResponse(200, store.issueLabels.map((l) => ({ ...l })));
  }
  const removeMatch = url.match(/^https:\/\/api\.github\.com\/repos\/the9ball\/\.dotfiles\/issues\/42\/labels\/(.+)$/);
  if (removeMatch && method === "DELETE") {
    if (removeLabelOverride) return removeLabelOverride();
    const name = decodeURIComponent(removeMatch[1]);
    const idx = store.issueLabels.findIndex((l) => l.name.toLowerCase() === name.toLowerCase());
    if (idx < 0) return jsonResponse(404, { message: "Not Found" });
    store.issueLabels.splice(idx, 1);
    return jsonResponse(200, store.issueLabels.map((l) => ({ ...l })));
  }
  const labelMatch = url.match(/^https:\/\/api\.github\.com\/repos\/the9ball\/\.dotfiles\/labels\/(.+)$/);
  if (labelMatch && method === "GET") {
    const found = store.repoLabels[decodeURIComponent(labelMatch[1]).toLowerCase()];
    if (!found) return jsonResponse(404, { message: "Not Found" });
    return jsonResponse(200, { ...found });
  }
  if (url === "https://api.github.com/repos/the9ball/.dotfiles/labels" && method === "POST") {
    if (createLabelOverride) return createLabelOverride(JSON.parse(opts.body));
    const payload = JSON.parse(opts.body);
    if (store.repoLabels[payload.name.toLowerCase()]) {
      return jsonResponse(422, { message: "Validation Failed: already_exists" });
    }
    const created = {
      id: nextLabelId++, name: payload.name, color: payload.color,
      description: payload.description !== undefined ? payload.description : null,
    };
    store.repoLabels[payload.name.toLowerCase()] = created;
    return jsonResponse(201, { ...created });
  }
  throw new Error(`unexpected fetch: ${method} ${url}`);
};
const labelPostCalls = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/issues/42/labels"));
const labelDeleteCalls = () => calls.filter((c) => c.method === "DELETE");
const labelCreateCalls = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/labels"));

// ---- ラベル付与: 正常系 ----
resetStore();
calls.length = 0;
const added = await toolAddLabels(env, { repo: "the9ball/.dotfiles", number: 42, labels: ["enhancement"] });
assert.equal(added.changed, true);
assert.deepEqual(added.added, ["enhancement"]);
assert.deepEqual(added.labels, ["bug", "muse-watch", "enhancement"]);
assert.equal(labelPostCalls().length, 1);
console.log("add labels PASS");

// ---- ラベル付与: 一部が既に付いている場合は新しい分だけ added に入る ----
resetStore();
const addedPartial = await toolAddLabels(env, { repo: "the9ball/.dotfiles", number: 42, labels: ["bug", "enhancement"] });
assert.equal(addedPartial.changed, true);
assert.deepEqual(addedPartial.added, ["enhancement"]);
assert.deepEqual(addedPartial.labels, ["bug", "muse-watch", "enhancement"]);
console.log("add labels partial PASS");

// ---- ラベル付与: すべて付いている場合は冪等 (POST せず、監査も書かない) ----
resetStore();
calls.length = 0;
const auditPuts = [];
const auditValues = [];
const envAudit = { ...env, AUDIT: { put: async (k, v) => { auditPuts.push(k); auditValues.push(v); } } };
const addedNone = await toolAddLabels(envAudit, { repo: "the9ball/.dotfiles", number: 42, labels: ["bug", "muse-watch"] });
assert.equal(addedNone.changed, false);
assert.deepEqual(addedNone.added, []);
assert.deepEqual(addedNone.labels, ["bug", "muse-watch"]);
assert.equal(labelPostCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("add labels idempotent PASS");

// ---- ラベル付与: 存在しないラベル名は GitHub のエラーとして返し、黙って作らない ----
resetStore();
calls.length = 0;
await assert.rejects(
  () => toolAddLabels(env, { repo: "the9ball/.dotfiles", number: 42, labels: ["no-such-label"] }),
  /label addition failed: 422/
);
assert.ok(!("no-such-label" in store.repoLabels));
assert.deepEqual(store.issueLabels.map((l) => l.name), ["bug", "muse-watch"]);
console.log("add labels nonexistent PASS");

// ---- ラベル付与: 入力検証と allowlist ----
await assert.rejects(
  () => toolAddLabels(env, { repo: "the9ball/.dotfiles", number: 42, labels: [] }),
  /labels must be an array/
);
await assert.rejects(
  () => toolAddLabels(env, { repo: "the9ball/.dotfiles", number: 42, labels: [""] }),
  /labels entry/
);
await assert.rejects(
  () => toolAddLabels(env, { repo: "the9ball/sandbox", number: 42, labels: ["bug"] }),
  /allowlist/
);
console.log("add labels validation PASS");

// ---- ラベル付与: 応答が確認できない場合は結果不明で、監査も書かない ----
resetStore();
auditPuts.length = 0;
addLabelsOverride = () => jsonResponse(200, [{ ...LABEL_BUG }]);
await assert.rejects(
  () => toolAddLabels(envAudit, { repo: "the9ball/.dotfiles", number: 42, labels: ["enhancement"] }),
  /outcome is unknown/
);
addLabelsOverride = null;
assert.equal(auditPuts.length, 0);
// 成功時は監査を 1 件だけ書く
const addedWithAudit = await toolAddLabels(envAudit, { repo: "the9ball/.dotfiles", number: 42, labels: ["enhancement"] });
assert.equal(addedWithAudit.changed, true);
assert.equal(auditPuts.length, 1);
const addAudit = JSON.parse(auditValues[0]);
assert.equal(addAudit.tool, "github_add_labels");
assert.deepEqual(addAudit.added, ["enhancement"]);
console.log("add labels response verification PASS");

// ---- ラベル取り外し: 正常系 ----
resetStore();
calls.length = 0;
const removed = await toolRemoveLabel(env, { repo: "the9ball/.dotfiles", number: 42, label: "bug" });
assert.equal(removed.changed, true);
assert.deepEqual(removed.labels, ["muse-watch"]);
assert.equal(labelDeleteCalls().length, 1);
assert.deepEqual(store.issueLabels.map((l) => l.name), ["muse-watch"]);
console.log("remove label PASS");

// ---- ラベル取り外し: 付いていない場合は冪等 (DELETE せず、監査も書かない) ----
resetStore();
calls.length = 0;
auditPuts.length = 0;
const removedNone = await toolRemoveLabel(envAudit, { repo: "the9ball/.dotfiles", number: 42, label: "enhancement" });
assert.equal(removedNone.changed, false);
assert.deepEqual(removedNone.labels, ["bug", "muse-watch"]);
assert.equal(labelDeleteCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("remove label idempotent PASS");

// ---- ラベル取り外し: 応答が確認できない場合は結果不明 ----
resetStore();
removeLabelOverride = () => jsonResponse(200, [{ ...LABEL_BUG }, { ...LABEL_WATCH }]);
await assert.rejects(
  () => toolRemoveLabel(env, { repo: "the9ball/.dotfiles", number: 42, label: "bug" }),
  /outcome is unknown/
);
removeLabelOverride = null;
await assert.rejects(
  () => toolRemoveLabel(env, { repo: "the9ball/sandbox", number: 42, label: "bug" }),
  /allowlist/
);
console.log("remove label response verification PASS");

// ---- ラベル作成: 正常系 (色は # を取り除いて小文字化する) ----
resetStore();
calls.length = 0;
const created = await toolCreateLabel(env, {
  repo: "the9ball/.dotfiles", name: "new-label", color: "#AABBCC", description: "a new label",
});
assert.equal(created.created, true);
assert.equal(created.name, "new-label");
assert.equal(created.color, "aabbcc");
assert.equal(created.description, "a new label");
assert.equal(store.repoLabels["new-label"].color, "aabbcc");
assert.equal(labelCreateCalls().length, 1);
console.log("create label PASS");

// ---- ラベル作成: 同名・同一属性なら冪等 (POST せず、監査も書かない) ----
resetStore();
calls.length = 0;
auditPuts.length = 0;
const createdNone = await toolCreateLabel(envAudit, {
  repo: "the9ball/.dotfiles", name: "bug", color: "d73a4a", description: "Something isn't working",
});
assert.equal(createdNone.created, false);
assert.equal(createdNone.id, LABEL_BUG.id);
assert.equal(labelCreateCalls().length, 0);
assert.equal(auditPuts.length, 0);
// 説明なし (null) のラベルも、説明を渡さなければ同一属性として扱う
const createdWatch = await toolCreateLabel(env, { repo: "the9ball/.dotfiles", name: "muse-watch", color: "0e8a16" });
assert.equal(createdWatch.created, false);
assert.equal(createdWatch.description, "");
console.log("create label idempotent PASS");

// ---- ラベル作成: 同名で属性が異なる場合は上書きせず拒否 ----
resetStore();
await assert.rejects(
  () => toolCreateLabel(env, {
    repo: "the9ball/.dotfiles", name: "bug", color: "000000", description: "Something isn't working",
  }),
  /already exists with different attributes/
);
await assert.rejects(
  () => toolCreateLabel(env, {
    repo: "the9ball/.dotfiles", name: "bug", color: "d73a4a", description: "changed description",
  }),
  /already exists with different attributes/
);
assert.equal(store.repoLabels.bug.color, "d73a4a");
assert.equal(store.repoLabels.bug.description, "Something isn't working");
assert.equal(labelCreateCalls().length, 0);
console.log("create label conflict PASS");

// ---- ラベル作成: 入力検証と allowlist ----
await assert.rejects(
  () => toolCreateLabel(env, { repo: "the9ball/.dotfiles", name: "x", color: "red" }),
  /color must be/
);
await assert.rejects(
  () => toolCreateLabel(env, { repo: "the9ball/.dotfiles", name: "x", color: "aabbcc", description: "d".repeat(101) }),
  /description must be/
);
await assert.rejects(
  () => toolCreateLabel(env, { repo: "the9ball/.dotfiles", name: "", color: "aabbcc" }),
  /name must be/
);
await assert.rejects(
  () => toolCreateLabel(env, { repo: "the9ball/sandbox", name: "x", color: "aabbcc" }),
  /allowlist/
);
console.log("create label validation PASS");

// ---- ラベル作成: 応答が確認できない場合は結果不明で、監査も書かない ----
resetStore();
auditPuts.length = 0;
createLabelOverride = () => jsonResponse(201, { id: 555, name: "other-label", color: "aabbcc", description: null });
await assert.rejects(
  () => toolCreateLabel(envAudit, { repo: "the9ball/.dotfiles", name: "probe-label", color: "aabbcc" }),
  /outcome is unknown/
);
createLabelOverride = null;
assert.equal(auditPuts.length, 0);
console.log("create label response verification PASS");

// ---- 事前状態のラベル一覧が不正な応答は空とみなさず fail-closed (付与) ----
resetStore();
calls.length = 0;
auditPuts.length = 0;
issueGetOverride = () => jsonResponse(200, {
  id: 4200, number: 42, html_url: "https://github.com/the9ball/.dotfiles/issues/42", labels: null,
});
await assert.rejects(
  () => toolAddLabels(envAudit, { repo: "the9ball/.dotfiles", number: 42, labels: ["enhancement"] }),
  /label state is unknown/
);
issueGetOverride = () => jsonResponse(200, {
  id: 4200, number: 42, html_url: "https://github.com/the9ball/.dotfiles/issues/42", labels: [{ id: 1 }],
});
await assert.rejects(
  () => toolAddLabels(envAudit, { repo: "the9ball/.dotfiles", number: 42, labels: ["enhancement"] }),
  /label state is unknown/
);
issueGetOverride = null;
assert.equal(labelPostCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("add labels malformed current state PASS");

// ---- 事前状態のラベル一覧が不正な応答は空とみなさず fail-closed (取り外し) ----
resetStore();
calls.length = 0;
auditPuts.length = 0;
issueGetOverride = () => jsonResponse(200, {
  id: 4200, number: 42, html_url: "https://github.com/the9ball/.dotfiles/issues/42", labels: null,
});
await assert.rejects(
  () => toolRemoveLabel(envAudit, { repo: "the9ball/.dotfiles", number: 42, label: "bug" }),
  /label state is unknown/
);
issueGetOverride = null;
assert.equal(labelDeleteCalls().length, 0);
assert.equal(auditPuts.length, 0);
console.log("remove label malformed current state PASS");

// ---- ラベル名 "." と ".." はパス逸脱のため拒否する ----
resetStore();
await assert.rejects(
  () => toolAddLabels(env, { repo: "the9ball/.dotfiles", number: 42, labels: [".."] }),
  /must not be/
);
await assert.rejects(
  () => toolRemoveLabel(env, { repo: "the9ball/.dotfiles", number: 42, label: "." }),
  /must not be/
);
await assert.rejects(
  () => toolCreateLabel(env, { repo: "the9ball/.dotfiles", name: "..", color: "aabbcc" }),
  /must not be/
);
console.log("dot-segment label names PASS");

// ---- ラベル作成: 応答の説明が不一致・欠落なら結果不明で、監査も書かない ----
resetStore();
auditPuts.length = 0;
createLabelOverride = () => jsonResponse(201, { id: 556, name: "desc-label", color: "aabbcc", description: "something else" });
await assert.rejects(
  () => toolCreateLabel(envAudit, { repo: "the9ball/.dotfiles", name: "desc-label", color: "aabbcc", description: "want" }),
  /outcome is unknown/
);
createLabelOverride = () => jsonResponse(201, { id: 557, name: "desc-label", color: "aabbcc", description: null });
await assert.rejects(
  () => toolCreateLabel(envAudit, { repo: "the9ball/.dotfiles", name: "desc-label", color: "aabbcc", description: "want" }),
  /outcome is unknown/
);
createLabelOverride = () => jsonResponse(201, { id: 558, name: "desc-label", color: "aabbcc" });
await assert.rejects(
  () => toolCreateLabel(envAudit, { repo: "the9ball/.dotfiles", name: "desc-label", color: "aabbcc" }),
  /outcome is unknown/
);
createLabelOverride = null;
assert.equal(auditPuts.length, 0);
console.log("create label description verification PASS");

// ---- ラベル作成: 既存ラベルの説明が文字列でない場合は状態不明として拒否 ----
resetStore();
store.repoLabels["weird-desc"] = { id: 9, name: "weird-desc", color: "aabbcc", description: 123 };
await assert.rejects(
  () => toolCreateLabel(env, { repo: "the9ball/.dotfiles", name: "weird-desc", color: "aabbcc" }),
  /label state is unknown/
);
console.log("create label malformed existing description PASS");

// ---- handleMcp の分岐: github_add_labels / github_create_label が実際に届く ----
resetStore();
const mcpReq = (msg) => ({ json: async () => msg });
const routedAdd = await handleMcp(env, mcpReq({
  jsonrpc: "2.0", id: 1, method: "tools/call",
  params: { name: "github_add_labels", arguments: { repo: "the9ball/.dotfiles", number: 42, labels: ["enhancement"] } },
}));
assert.equal(routedAdd.result.isError, undefined);
assert.equal(JSON.parse(routedAdd.result.content[0].text).changed, true);
const routedCreate = await handleMcp(env, mcpReq({
  jsonrpc: "2.0", id: 2, method: "tools/call",
  params: { name: "github_create_label", arguments: { repo: "the9ball/.dotfiles", name: "routed-label", color: "123abc" } },
}));
assert.equal(routedCreate.result.isError, undefined);
assert.equal(JSON.parse(routedCreate.result.content[0].text).created, true);
const routedRemove = await handleMcp(env, mcpReq({
  jsonrpc: "2.0", id: 3, method: "tools/call",
  params: { name: "github_remove_label", arguments: { repo: "the9ball/.dotfiles", number: 42, label: "bug" } },
}));
assert.equal(routedRemove.result.isError, undefined);
assert.equal(JSON.parse(routedRemove.result.content[0].text).changed, true);
console.log("handleMcp routes PASS");

console.log("label-tools test PASS (all)");
