// chat: the owner's chat client and the Desk behind it. It holds nothing that spends: work goes to Claude Code on a
// bot's Sprite, tools go through tools, money goes through the gateway.
//
//   GET  /v1/box/connect      a bot Sprite's box WebSocket, under its bot token -> its account's Desk
//   GET  /v1/box/attachments/<key>  a file the owner attached for this Sprite's bot, under its bot token
//   GET  /v1/box/terminal/<ticket>  a box's PTY socket for an open terminal, under its bot token -> the Terminal
//   /v1/client/*              the chat client: sign-in, its session cookie, its WebSocket to its account's Desk (client.ts)
//   anything else             the client's static files (web/dist)
import type { Identity } from "../../gateway/src/identity";
import { resolveBot } from "../../gateway/src/principal";
import { isBotAttachment } from "./attachments";
import { clientRoute } from "./client";
import { Desk, deskOf } from "./desk";
import type { Env } from "./env";
import { terminal } from "./terminal";
import { checkCatalog } from "./abilityCheck";

// A package that fails its check stops the Worker here, before any request reaches a broken ability.
checkCatalog();

export { Desk };
export { Terminal } from "./terminal";
export { ChatRpc } from "./rpc";

interface Box {
  who: Identity;
  token: string;
  desk: DurableObjectStub<Desk>;
}

async function boxOf(request: Request, env: Env): Promise<Box | null> {
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return null;
  const who = await resolveBot(env.GATEWAY, token);
  return who ? { who, token, desk: deskOf(env, who.account) } : null;
}

async function boxConnect(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
  const box = await boxOf(request, env);
  if (!box) return new Response(null, { status: 401 });
  const headers = new Headers({ upgrade: "websocket", "x-bot-token": box.token });
  if (box.who.legacyMachine) headers.set("x-sprite", box.who.legacyMachine);
  else headers.set("x-bot-id", box.who.bot);
  return box.desk.fetch(new Request(request, { headers }));
}

async function boxTerminal(request: Request, env: Env, ticket: string): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
  const box = await boxOf(request, env);
  if (!box) return new Response(null, { status: 401 });
  const sprite = box.who.legacyMachine ?? (await box.desk.spriteOfBot(box.who.bot));
  if (!sprite) return new Response(null, { status: 401 });
  const headers = new Headers({ upgrade: "websocket", "x-side": "box", "x-sprite": sprite });
  return terminal(env, ticket).fetch(new Request(request, { headers }));
}

async function boxAttachment(request: Request, env: Env, key: string): Promise<Response> {
  const box = await boxOf(request, env);
  if (!box) return new Response(null, { status: 401 });
  const bot = await box.desk.botForBox(box.who);
  if (!bot) return new Response(null, { status: box.who.legacyMachine ? 403 : 401 });
  if (!isBotAttachment(key, box.who.account, bot)) return new Response(null, { status: 403 });
  const object = await env.FILES?.get(key);
  if (!object) return new Response(null, { status: 404 });
  return new Response(object.body, { headers: { "content-type": object.httpMetadata?.contentType ?? "application/octet-stream", "content-length": String(object.size) } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/v1/box/config" && request.method === "GET") {
      const box = await boxOf(request, env);
      if (!box) return new Response(null, { status: 401 });
      const bundle = await box.desk.bundleFor(box.who, request.headers.get("x-bucky-context") === "search");
      if (!bundle) return new Response(null, { status: box.who.legacyMachine ? 403 : 401 });
      return Response.json(bundle, { headers: { "cache-control": "no-store" } });
    }
    if (path === "/v1/box/change" && request.method === "POST") {
      const box = await boxOf(request, env);
      if (!box) return new Response(null, { status: 401 });
      const call = await request.json().catch(() => null);
      const answer = await box.desk.boxChange(box.who, call);
      return answer ? Response.json(answer) : new Response(null, { status: 401 });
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
