// chat: the owner's chat client and the Desk behind it. It holds nothing that spends: work goes to Claude Code on a
// bot's Sprite, tools go through tools, money goes through the gateway.
//
//   GET  /v1/box/connect      a bot Sprite's box WebSocket, under its bot token -> the Desk
//   GET  /v1/box/attachments/<key>  a file the owner attached for this Sprite's bot, under its bot token
//   GET  /v1/box/terminal/<ticket>  a box's PTY socket for an open terminal, under its bot token -> the Terminal
//   /v1/client/*              the owner's chat client: passkey sign-in, its session cookie, its WebSocket (client.ts)
//   anything else             the client's static files (web/dist)
import { founderMachine } from "../../gateway/src/principal";
import { clientRoute } from "./client";
import { Desk, desk } from "./desk";
import type { Env } from "./env";
import { terminal } from "./terminal";

export { Desk };
export { Terminal } from "./terminal";
export { ChatRpc } from "./rpc";

async function boxConnect(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return new Response(null, { status: 401 });
  // A project Sprite's bot token is named after the Sprite.
  const sprite = await founderMachine(env.GATEWAY, token);
  if (sprite === null) return new Response(null, { status: 401 });
  const headers = new Headers({ upgrade: "websocket", "x-sprite": sprite, "x-bot-token": token });
  return desk(env).fetch(new Request(request, { headers }));
}

async function boxTerminal(request: Request, env: Env, ticket: string): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const sprite = token ? await founderMachine(env.GATEWAY, token) : null;
  if (sprite === null) return new Response(null, { status: 401 });
  const headers = new Headers({ upgrade: "websocket", "x-side": "box", "x-sprite": sprite });
  return terminal(env, ticket).fetch(new Request(request, { headers }));
}

async function boxAttachment(request: Request, env: Env, key: string): Promise<Response> {
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const sprite = token ? await founderMachine(env.GATEWAY, token) : null;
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
    if (path === "/v1/box/config" && request.method === "GET") {
      const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      const sprite = token && await founderMachine(env.GATEWAY, token);
      if (!sprite) return new Response(null, { status: 401 });
      const bundle = await desk(env).bundleFor(sprite);
      if (!bundle) return new Response(null, { status: 403 });
      return Response.json(bundle, { headers: { "cache-control": "no-store" } });
    }
    if (path === "/v1/box/connect" && request.method === "GET") return boxConnect(request, env);
    const ticket = /^\/v1\/box\/terminal\/(tt_[A-Za-z0-9_-]{22})$/.exec(path)?.[1];
    if (ticket && request.method === "GET") return boxTerminal(request, env, ticket);
    if (path.startsWith("/v1/box/attachments/") && request.method === "GET") {
      return boxAttachment(request, env, decodeURIComponent(path.slice("/v1/box/attachments/".length)));
    }
    if (path.startsWith("/v1/client/")) return clientRoute(request, env, path);
    if (path.startsWith("/v1/") || !env.ASSETS) return Response.json({ error: "not_found" }, { status: 404 });
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
