import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// src/index.js から公開オリジンの定義とエントリポイントを取り出す。
// CI は依存を入れずに実行するため、OAuthProvider は代役を使う。
const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
const pick = (from, to) => {
  const start = src.indexOf(from);
  const end = to ? src.indexOf(to, start) : src.length;
  assert.ok(start >= 0 && end > start, `range not found: ${from}`);
  return src.slice(start, end);
};

class FakeProvider {
  constructor(options) { this.options = options; }
  fetch(req, env, ctx) {
    // 本物と同じく、未設定のときだけヘルパーを env へ書き込む。
    if (!env.OAUTH_PROVIDER) env.OAUTH_PROVIDER = this;
    return { resource: this.options.resourceMetadata, helper: env.OAUTH_PROVIDER, provider: this, env, ctx };
  }
}

const code = pick("const WORKERS_DEV_ORIGIN", "const GITHUB_AUTHORIZE_URL")
  + pick("function createProvider(").replace("export default", "return");
const worker = new Function("OAuthProvider", "McpApiHandler", "DefaultHandler", "POST_SCOPE", code)(FakeProvider, {}, {}, "poster:post");

const DEV = "https://github-poster-dot.shaula-756.workers.dev";
const CUSTOM = "https://the9ball-dot-agent.the9ball.net";
const env = { OAUTH_KV: {} };
const ctx = {};
const call = (origin) => worker.fetch(new Request(`${origin}/mcp`), env, ctx);

for (const origin of [DEV, CUSTOM, DEV]) {
  const r = call(origin);
  assert.deepEqual(r.resource, { resource: `${origin}/mcp`, authorization_servers: [origin] });
  assert.equal(r.helper, r.provider, "helper must belong to the provider of the requested host");
  assert.equal(r.env.OAUTH_KV, env.OAUTH_KV);
  assert.equal(r.ctx, ctx);
}
assert.equal(env.OAUTH_PROVIDER, undefined, "shared env must stay untouched");

// 未登録のホスト (プレビュー URL) は workers.dev 用で扱う。
assert.equal(call("https://abc123-github-poster-dot.shaula-756.workers.dev").resource.resource, `${DEV}/mcp`);

// 独自ドメインの設定とコードのずれ、workers.dev の意図しない停止を防ぐ。
assert.ok(toml.includes(`pattern = "${new URL(CUSTOM).hostname}"\ncustom_domain = true`));
assert.match(toml, /^workers_dev = true$/m);

console.log("hosts tests passed");
