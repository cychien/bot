// chat: the owner's Telegram bot. It holds the Telegram token and nothing that spends: work goes to Claude Code on a
// project's Sprite, tools go through tools, money goes through the gateway.
//
//   POST /telegram/webhook    Telegram -> verify secret, owner only -> Desk.receive -> 200 carrying the 👀 reaction
//   GET  /v1/box/connect      a project Sprite's box WebSocket, under its bot token -> the Desk
//
// Inert in phase 1 (services/phase.json): the webhook answers 200 with an empty body and does nothing, and box connect
// answers 403.
import { Desk, desk } from "./desk";
import type { Env } from "./env";
import { parseUpdate, verifySecret, webhookAnswer } from "./telegram";

export { Desk };
export { ChatRpc } from "./rpc";

async function telegramWebhook(request: Request, env: Env): Promise<Response> {
  // phase 1 -> 200, empty body
  // secrets missing -> 503; !verifySecret -> 401
  // inbound = parseUpdate(await request.json(), Number(env.OWNER_TELEGRAM_ID)) ?? return 200 {}
  // ack = await desk(env).receive(inbound)          -- stored before the 200; a 5xx makes Telegram retry, deduped
  // return webhookAnswer(ack.chat, ack.message, ack.emoji)
  throw new Error("not implemented");
}

async function boxConnect(request: Request, env: Env): Promise<Response> {
  // phase 1 -> 403
  // Upgrade: websocket required -> 426
  // sprite = await env.GATEWAY.machineToken(bearer) ?? 401   -- a project Sprite's bot token is named after the Sprite
  // forward = new Request(request, { headers: { ...request.headers, "x-sprite": sprite } }); return desk(env).fetch(forward)
  //   (the Desk answers 403 for a Sprite that is no project's)
  throw new Error("not implemented");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/telegram/webhook" && request.method === "POST") return telegramWebhook(request, env);
    if (path === "/v1/box/connect" && request.method === "GET") return boxConnect(request, env);
    return Response.json({ error: "not_found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
