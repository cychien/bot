// chat: the owner's Telegram bot. It holds the Telegram token and nothing that spends: work goes to Claude Code on a
// project's Sprite, tools go through tools, money goes through the gateway.
//
//   POST /telegram/webhook    Telegram -> verify secret, owner only -> Desk.receive -> 200 carrying the 👀 reaction
//   GET  /v1/box/connect      a project Sprite's box WebSocket, under its bot token -> the Desk
//   GET  /v1/box/attachments/<key>  a file the owner attached for this Sprite's bot, under its bot token
//   /v1/client/*              the owner's chat client: passkey sign-in, its session cookie, its WebSocket (client.ts)
//   anything else             the client's static files (web/dist)
//
// In phase 1 (services/phase.json) the webhook answers 200 with an empty body and does nothing; boxes still connect,
// for land work.
import { clientRoute } from "./client";
import { Desk, desk } from "./desk";
import type { Env } from "./env";
import { PHASE } from "./phase";
import { parseUpdate, verifySecret, webhookAnswer } from "./telegram";

export { Desk };
export { ChatRpc } from "./rpc";

function nothing(): Response {
  return new Response(null, { status: 200 });
}

async function telegramWebhook(request: Request, env: Env): Promise<Response> {
  if (PHASE !== 2) return nothing();
  if (!env.TELEGRAM_API_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET || !env.OWNER_TELEGRAM_ID) {
    return Response.json({ error: "not_configured" }, { status: 503 });
  }
  if (!(await verifySecret(request, env.TELEGRAM_WEBHOOK_SECRET))) return new Response(null, { status: 401 });
  const inbound = parseUpdate(await request.json().catch(() => null), Number(env.OWNER_TELEGRAM_ID));
  if (!inbound) return nothing();
  // Stored before the 200; a 5xx makes Telegram retry, and the Desk dedupes the update.
  const ack = await desk(env).receive(inbound);
  return webhookAnswer(ack.chat, ack.message, ack.emoji);
}

async function boxConnect(request: Request, env: Env): Promise<Response> {
  if (PHASE === 2 && (!env.TELEGRAM_API_TOKEN || !env.OWNER_TELEGRAM_ID)) return Response.json({ error: "not_configured" }, { status: 503 });
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return new Response(null, { status: 401 });
  // A project Sprite's bot token is named after the Sprite.
  const sprite = await env.GATEWAY.machineToken(token);
  if (sprite === null) return new Response(null, { status: 401 });
  const headers = new Headers(request.headers);
  headers.delete("authorization");
  headers.set("x-sprite", sprite);
  // The Desk checks it again while the link lasts, so revoking it ends the link.
  headers.set("x-bot-token", token);
  return desk(env).fetch(new Request(request, { headers }));
}

async function boxAttachment(request: Request, env: Env, key: string): Promise<Response> {
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const sprite = token ? await env.GATEWAY.machineToken(token) : null;
  if (sprite === null) return new Response(null, { status: 401 });
  const bot = await desk(env).botOfSprite(sprite);
  if (bot === null || !key.startsWith(`att/${bot}/`)) return new Response(null, { status: 403 });
  const object = await env.FILES?.get(key);
  if (!object) return new Response(null, { status: 404 });
  return new Response(object.body, { headers: { "content-type": object.httpMetadata?.contentType ?? "application/octet-stream", "content-length": String(object.size) } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/telegram/webhook" && request.method === "POST") return telegramWebhook(request, env);
    if (path === "/v1/box/connect" && request.method === "GET") return boxConnect(request, env);
    if (path.startsWith("/v1/box/attachments/") && request.method === "GET") {
      return boxAttachment(request, env, decodeURIComponent(path.slice("/v1/box/attachments/".length)));
    }
    if (path.startsWith("/v1/client/")) return clientRoute(request, env, path);
    if (path.startsWith("/v1/") || !env.ASSETS) return Response.json({ error: "not_found" }, { status: 404 });
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
