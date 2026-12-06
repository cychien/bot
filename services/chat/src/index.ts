// chat: the owner's Telegram bot. It holds the Telegram token and nothing that spends: work goes to Claude Code on
// a box, tools go through the tools, money goes through the gateway.
//
//   POST /telegram/webhook    Telegram -> verify secret, owner only -> Desk.receive -> 200 carrying the 👀 reaction
//   GET  /v1/box/connect      a box daemon's WebSocket, under its gateway machine token -> the Desk
import { Desk, desk } from "./desk";
import { type Env, boxes } from "./env";
import { parseUpdate, verifySecret, webhookAnswer } from "./telegram";

export { Desk };
export { ChatRpc } from "./rpc";

async function telegramWebhook(request: Request, env: Env): Promise<Response> {
  // secrets missing -> 503; !verifySecret -> 401
  // inbound = parseUpdate(await request.json(), Number(env.OWNER_TELEGRAM_ID)) ?? return 200 {}
  // ack = await desk(env).receive(inbound)          -- stored before the 200; a 5xx makes Telegram retry, deduped
  // return webhookAnswer(ack.chat, ack.message, ack.emoji)
  throw new Error("not implemented");
}

async function boxConnect(request: Request, env: Env): Promise<Response> {
  // Upgrade: websocket required -> 426
  // machine = await env.GATEWAY.machineToken(bearer) ?? 401
  // box = boxes(env).find(b => b.machine === machine) ?? 403 "this machine is not one of BOXES"
  // forward = new Request(request, { headers: { ...request.headers, "x-box": box.name } }); return desk(env).fetch(forward)
  throw new Error("not implemented");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/telegram/webhook" && request.method === "POST") return telegramWebhook(request, env);
    if (path === "/v1/box/connect" && request.method === "GET") return boxConnect(request, env);
    return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });
  },
} satisfies ExportedHandler<Env>;
