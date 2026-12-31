// chat: the owner's chat client and the Desk behind it. It holds nothing that spends: work goes to Claude Code on a
// bot's Sprite, tools go through tools, money goes through the gateway.
//
//   GET  /v1/box/connect      a bot Sprite's box WebSocket, under its bot token -> its account's Desk
//   GET  /v1/box/attachments/<key>  a file the owner attached for this Sprite's bot, under its bot token
//   PUT  /v1/box/artifacts    a file of this Sprite's workspace: for a turn's reply, or for the owner who opened a link
//   GET  /v1/box/terminal/<ticket>  a box's PTY socket for an open terminal, under its bot token -> the Terminal
//   GET  /v1/box/screen/<ticket>    a box's socket for the owner's look at its screen, under its bot token -> the Screen
//   GET  /v1/box/companion/<ticket>  a box's socket to its owner's computer, under its bot token -> the Companion
//   /v1/client/*              the chat client: sign-in, its session cookie, its WebSocket to its account's Desk (client.ts)
//   anything else             the client's static files (web/dist)
import type { Identity } from "../../gateway/src/identity";
import { resolveBot } from "../../gateway/src/principal";
import { boxArtifact } from "./artifacts";
import { clientRoute } from "./client";
import { Desk, deskOf } from "./desk";
import type { Env } from "./env";
import { ticketed } from "./tickets";
import { checkCatalog } from "./abilityCheck";

// A package that fails its check stops the Worker here, before any request reaches a broken ability.
checkCatalog();

export { Desk };
export { Companion } from "./companion";
export { Screen } from "./screen";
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

async function boxSocket(request: Request, env: Env, to: { fetch(request: Request): Promise<Response> }): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
  const box = await boxOf(request, env);
  if (!box) return new Response(null, { status: 401 });
  const sprite = box.who.legacyMachine ?? (await box.desk.spriteOfBot(box.who.bot));
  if (!sprite) return new Response(null, { status: 401 });
  const headers = new Headers({ upgrade: "websocket", "x-side": "box", "x-sprite": sprite });
  return to.fetch(new Request(request, { headers }));
}

async function boxAttachment(request: Request, env: Env, key: string): Promise<Response> {
  const box = await boxOf(request, env);
  if (!box) return new Response(null, { status: 401 });
  const status = await box.desk.boxFileStatus(box.who, key, request.headers.get("x-bucky-file-grant"));
  if (status !== 200) return new Response(null, { status });
  const object = await env.FILES?.get(key);
  if (!object) return new Response(null, { status: 404 });
  return new Response(object.body, { headers: { "content-type": object.httpMetadata?.contentType ?? "application/octet-stream", "content-length": String(object.size) } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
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
    if (path === "/v1/box/artifacts" && ["PUT", "POST", "DELETE"].includes(request.method)) {
      const box = await boxOf(request, env);
      return box ? boxArtifact(request, env, url, box) : new Response(null, { status: 401 });
    }
    const pair = path.startsWith("/v1/box/") && request.method === "GET" ? ticketed(env, path) : null;
    if (pair) return boxSocket(request, env, pair);
    if (path.startsWith("/v1/box/attachments/") && request.method === "GET") {
      return boxAttachment(request, env, decodeURIComponent(path.slice("/v1/box/attachments/".length)));
    }
    if (path.startsWith("/v1/client/")) return clientRoute(request, env, path);
    // While a release spreads, a page may name a script that is not here yet. The page in its place would be kept as that script.
    if (path.startsWith("/v1/") || path.startsWith("/assets/") || !env.ASSETS) return Response.json({ error: "not_found" }, { status: 404, headers: { "cache-control": "no-store" } });
    return env.ASSETS.fetch(new Request(new URL("/", url), request));
  },
} satisfies ExportedHandler<Env>;
