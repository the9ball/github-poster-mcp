// mcp-probe: ChatGPT (Dot) からカスタム MCP を呼べるか検証するための使い捨て Worker。
// 認証なし。ツールは固定文字列を返すだけで、外部への書き込みは一切しない。
// 検証が終わったら Cloudflare プロジェクトごと削除する。
function result(id, r) { return { jsonrpc: "2.0", id, result: r }; }
function error(id, code, message) { return { jsonrpc: "2.0", id, error: { code, message } }; }

const TOOLS = [{
  name: "probe_echo",
  description: "Feasibility probe. Returns a fixed confirmation string with the current time. Takes no arguments and has no side effects.",
  inputSchema: { type: "object", properties: {} },
}];

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname !== "/mcp" || req.method !== "POST") return new Response("not found", { status: 404 });
    let msg;
    try { msg = await req.json(); } catch (_) { return new Response("bad request", { status: 400 }); }
    console.log(JSON.stringify({ probe: "call", method: msg.method, ua: req.headers.get("User-Agent"), ts: new Date().toISOString() }));
    if (msg.method === "initialize") {
      return Response.json(result(msg.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "mcp-probe", version: "0.1.0" } }));
    }
    if (msg.method === "ping") return Response.json(result(msg.id, {}));
    if (msg.method && msg.method.startsWith("notifications/")) return new Response(null, { status: 202 });
    if (msg.method === "tools/list") return Response.json(result(msg.id, { tools: TOOLS }));
    if (msg.method === "tools/call") {
      const name = (msg.params || {}).name;
      if (name !== "probe_echo") {
        return Response.json(result(msg.id, { content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true }));
      }
      const text = `mcp-probe reached: ${new Date().toISOString()}`;
      return Response.json(result(msg.id, { content: [{ type: "text", text }] }));
    }
    return Response.json(error(msg.id, -32601, `method not found: ${msg.method}`));
  },
};
