// chat: the owner's chat client and the Desk behind it. It holds nothing that spends: work goes to Claude Code on a
// bot's Sprite, tools go through tools, money goes through the gateway.
//
//   GET  /v1/box/connect      a bot Sprite's box WebSocket, under its bot token -> its account's Desk
//   GET  /v1/box/attachments/<key>  a file the owner attached for this Sprite's bot, under its bot token
//   PUT  /v1/box/artifacts    a file of this Sprite's workspace: for a turn's reply, or for the owner who opened a link
//   GET  /v1/box/terminal/<ticket>  a box's PTY socket for an open terminal, under its bot token -> the Terminal
//   GET  /v1/box/screen/<ticket>    a box's socket for the owner's look at its screen, under its bot token -> the Screen
//   /v1/client/*              the chat client: sign-in, its session cookie, its WebSocket to its account's Desk (client.ts)
//   anything else             the client's static files (web/dist)
import type { Identity } from "../../gateway/src/identity";
import { resolveBot } from "../../gateway/src/principal";
import { attachmentKey, attachmentName, isBotAttachment } from "./attachments";
import { clientRoute } from "./client";
import { Desk, deskOf } from "./desk";
import type { Env } from "./env";
import { screen } from "./screen";
import { terminal } from "./terminal";
import { checkCatalog } from "./abilityCheck";
import { ATTACHMENT_MAX_BYTES, type AttachmentRef } from "./wire";

// A package that fails its check stops the Worker here, before any request reaches a broken ability.
checkCatalog();

export { Desk };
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
  const bot = await box.desk.botForBox(box.who);
  if (!bot) return new Response(null, { status: box.who.legacyMachine ? 403 : 401 });
  if (!isBotAttachment(key, box.who.account, bot)) return new Response(null, { status: 403 });
  const object = await env.FILES?.get(key);
  if (!object) return new Response(null, { status: 404 });
  return new Response(object.body, { headers: { "content-type": object.httpMetadata?.contentType ?? "application/octet-stream", "content-length": String(object.size) } });
}

const ARTIFACT_MIME = new Map([
  ["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["gif", "image/gif"], ["webp", "image/webp"],
]);

async function boxArtifact(request: Request, env: Env, url: URL): Promise<Response> {
  const box = await boxOf(request, env);
  if (!box) return new Response(null, { status: 401 });
  const bot = await box.desk.botForBox(box.who);
  if (!bot) return new Response(null, { status: 403 });
  const ask = url.searchParams.get("ask");
  const turn = url.searchParams.get("turn") ?? "";
  const wanted = ask ?? turn;
  const id = url.searchParams.get("id") ?? "";
  const name = attachmentName(url.searchParams.get("name") ?? "");
  if (!wanted || wanted.length > 250 || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id) || !name) {
    return Response.json({ error: "The attachment needs a turn, file id and filename." }, { status: 400 });
  }
  const length = request.headers.get("content-length");
  const size = length === null ? NaN : Number(length);
  if (!Number.isSafeInteger(size) || size < 0) return Response.json({ error: "The upload has no length." }, { status: 411 });
  if (size > ATTACHMENT_MAX_BYTES) return Response.json({ error: "The file is over 25 MB." }, { status: 413 });
  if (!env.FILES) return Response.json({ error: "Attachments are not set up." }, { status: 503 });
  if (!request.body && size > 0) return Response.json({ error: "The upload has no file body." }, { status: 400 });
  const extension = /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  const mime = ARTIFACT_MIME.get(extension) ?? (request.headers.get("content-type") === "text/plain" ? "text/plain" : "application/octet-stream");
  const ref: AttachmentRef = { key: attachmentKey(box.who.account, bot, name, id), name, mime, size };
  const denied = (error: string) => Response.json({ error }, { status: 409 });
  const admit = (stored: boolean) => (ask === null ? box.desk.boxArtifact(box.who, turn, ref, stored) : box.desk.boxFile(box.who, ask, ref, stored));
  const before = await admit(false);
  if (before === "attached") return Response.json(ref);
  if (before !== "ready") return denied(before);
  const stored = await env.FILES.put(ref.key, request.body?.pipeThrough(new FixedLengthStream(size)) ?? new Uint8Array(), {
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: mime },
    customMetadata: { turn },
  });
  if (!stored) {
    const previous = await env.FILES.head(ref.key);
    if (!previous || previous.customMetadata?.turn !== turn || previous.size !== size) return denied("The file id is already in use.");
  }
  const after = await admit(true);
  if (after === "attached") return Response.json(ref);
  if (stored && ask === null) await env.FILES.delete(ref.key);
  return denied(after);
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
    if (path === "/v1/box/artifacts" && request.method === "PUT") return boxArtifact(request, env, url);
    const ticket = /^\/v1\/box\/terminal\/(tt_[A-Za-z0-9_-]{22})$/.exec(path)?.[1];
    if (ticket && request.method === "GET") return boxSocket(request, env, terminal(env, ticket));
    const look = /^\/v1\/box\/screen\/(ts_[A-Za-z0-9_-]{22})$/.exec(path)?.[1];
    if (look && request.method === "GET") return boxSocket(request, env, screen(env, look));
    if (path.startsWith("/v1/box/attachments/") && request.method === "GET") {
      return boxAttachment(request, env, decodeURIComponent(path.slice("/v1/box/attachments/".length)));
    }
    if (path.startsWith("/v1/client/")) return clientRoute(request, env, path);
    if (path.startsWith("/v1/") || !env.ASSETS) return Response.json({ error: "not_found" }, { status: 404 });
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
