// The owner's chat client: sign-in with a passkey the gateway keeps, a session cookie, and the client's WebSocket to the
// Desk. Everything here answers 401 without a live session; the static shell the assets binding serves holds no data.
import { revokeAccess, type ConnectorEdit } from "../../gateway/src/connectors/recipes";
import { credentialFields, suppliedSecrets } from "../../gateway/src/connectors/credentials";
import { announcementImage } from "../../gateway/src/announcementImages";
import { githubLabel } from "../../gateway/src/connector";
import { clientDevice } from "../../gateway/src/principal";
import type { ClientSite } from "../../gateway/src/contract";
import { FOUNDER, type SignedIn } from "../../gateway/src/identity";
import { nextPath } from "../../gateway/src/signinText";
import { escapeHtml } from "../../gateway/src/util";
import { attachmentKey, attachmentName, isAccountAttachment } from "./attachments";
import { mediaType } from "./fileTypes";
import { deskOf } from "./desk";
import { appleDevice } from "./apns";
import type { Env } from "./env";
import { appleKey } from "./pushes";
import { byteCount, uploadPart } from "./multipart";
import { SMALL_FILE_MAX_BYTES, FILE_MAX_BYTES, type AttachmentRef } from "./wire";
import { NOTIFICATIONS, quickReply } from "./clientwire";
import { pushSubscription } from "./webpush";
import { ticketed } from "./tickets";

export const SESSION_COOKIE = "__Host-session";
const SESSION_DAYS = 30;

const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

const signedOut = () => json({ error: "signed out" }, 401);

/** Where the client runs, from this Worker's own config. Unset, the client is off. */
export function clientSite(env: Env): ClientSite | null {
  if (!env.APP_ORIGIN) return null;
  const origin = new URL(env.APP_ORIGIN).origin;
  return { origin, rpID: env.RP_ID || new URL(origin).hostname };
}

export function sessionToken(request: Request): string | null {
  return cookie(request, SESSION_COOKIE);
}

function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`;
}

const CLEARED = `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;

/** Ties a Google sign-in to the browser that started it. Lax, because Google's redirect back is a cross-site navigation. */
export const SIGN_IN_COOKIE = "__Host-signin";
const SIGN_IN_COOKIE_S = 600;
const SIGN_IN_CLEARED = `${SIGN_IN_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
/** The page a sign-in started from, so that a refusal or a change of mind comes back to it as well. */
const RETURN_COOKIE = "__Host-signin-return";
const RETURN_CLEARED = `${RETURN_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

/** The origin a sign-in started from when it is not the client's own but one SIGNIN_RETURN_ORIGINS trusts, else "". */
function returnOrigin(env: Env, site: ClientSite, value: string | null): string {
  if (!value || !URL.canParse(value)) return "";
  const url = new URL(value);
  if (url.origin === site.origin) return "";
  const anyPort = `${url.protocol}//${url.hostname}:*`;
  const trusted = (env.SIGNIN_RETURN_ORIGINS ?? "").split(",").map((origin) => origin.trim());
  return trusted.includes(url.origin) || (url.port !== "" && trusted.includes(anyPort)) ? url.origin : "";
}

/** The page that a sign-in's cookie names, as an origin and a path to put together. */
function returnPage(env: Env, site: ClientSite, page: string): { origin: string; path: string } {
  const origin = returnOrigin(env, site, page);
  return { origin, path: nextPath(origin ? page.slice(origin.length) : page) };
}

function withReason(path: string, reason: string): string {
  const page = new URL(path, "https://page.invalid");
  page.searchParams.set("signin_error", reason);
  return page.pathname + page.search;
}

function cookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=") || null;
  }
  return null;
}

function redirect(location: string, cookies: string[]): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status: 302, headers });
}

/** The challenge of the app that sent its owner straight here. They just chose their account for it, so it needs no press
 * of its own, unlike the page that an open session alone would get past. */
function appChallenge(next: string): string | null {
  const page = new URL(next, "https://page.invalid");
  return page.pathname === "/open-app" && page.searchParams.has("direct") ? page.searchParams.get("challenge") : null;
}

/** Google sign-in: the start sends the browser to Google, the callback signs it in and goes on to where it was
 * headed. A refusal goes back to the sign-in page with its reason code, never with words of its own. */
async function google(request: Request, env: Env, site: ClientSite, path: string): Promise<Response> {
  const url = new URL(request.url);
  if (path === "/v1/client/signin") {
    const from = returnOrigin(env, site, url.searchParams.get("from"));
    const next = nextPath(url.searchParams.get("next"));
    const nonce = crypto.randomUUID();
    const started = await env.GATEWAY.googleStart(site, {
      nonce,
      invite: url.searchParams.get("invite"),
      device: device(url.searchParams.get("device")),
      next,
    });
    if ("reason" in started) return redirect(from + withReason(next, started.reason), []);
    return redirect(started.url, [
      `${SIGN_IN_COOKIE}=${nonce}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SIGN_IN_COOKIE_S}`,
      `${RETURN_COOKIE}=${encodeURIComponent(from + next)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SIGN_IN_COOKIE_S}`,
    ]);
  }
  const back = returnPage(env, site, decodeURIComponent(cookie(request, RETURN_COOKIE) ?? "/"));
  const cleared = [SIGN_IN_CLEARED, RETURN_CLEARED];
  if (url.searchParams.has("error") && !url.searchParams.has("code")) return redirect(back.origin + back.path, cleared);
  const finished = await env.GATEWAY.googleFinish(site, {
    code: url.searchParams.get("code") ?? "",
    state: url.searchParams.get("state") ?? "",
    nonce: cookie(request, SIGN_IN_COOKIE) ?? "",
  });
  if ("reason" in finished) return redirect(back.origin + withReason(back.path, finished.reason), cleared);
  const cookies = [...cleared, sessionCookie(finished.session)];
  const challenge = appChallenge(finished.next);
  const app = challenge ? await env.GATEWAY.appCode(finished.session, challenge) : null;
  if (app && "code" in app) return redirect(`bucky://signed-in?${new URLSearchParams({ code: app.code })}`, cookies);
  return redirect(back.origin + finished.next, cookies);
}

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    const parsed = await request.json();
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function device(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 64) : "device";
}

/** A request that changes state, or opens the socket, must come from the client's own page. */
function fromClient(request: Request, site: ClientSite): boolean {
  return request.headers.get("origin") === site.origin;
}

function signedIn(answer: { session: string } | { error: string }): Response {
  if ("error" in answer) return json({ error: answer.error }, 400);
  return json({ ok: true }, 200, { "set-cookie": sessionCookie(answer.session) });
}

async function upload(request: Request, env: Env, session: SignedIn): Promise<Response> {
  if (!env.FILES) return json({ error: "Attachments are not set up." }, 503);
  const params = new URL(request.url).searchParams;
  const desk = deskOf(env, session.account);
  const length = byteCount(request.headers.get("content-length"));
  const id = params.get("id");
  if (id !== null && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) return json({ error: "Invalid upload ID." }, 400);
  if (id && request.method === "PUT") {
    const part = byteCount(params.get("part"));
    const pending = await desk.pendingUpload(id, part, length);
    if (!pending) return json({ error: "This upload expired. Attach the file again." }, 410);
    if ("status" in pending) return json({ error: pending.error }, pending.status);
    return uploadPart(request, env.FILES.resumeMultipartUpload(pending.key, pending.upload), pending.size, part);
  }
  if (id && request.method === "DELETE") return desk.changeUpload(id, { op: "cancel" });
  if (id && request.method === "POST" && !params.has("size")) {
    if (!(length <= 32_768)) return json({ error: "Invalid part list." }, 400);
    return desk.changeUpload(id, { op: "finish", parts: (await body(request)).parts });
  }
  if (!id && request.method !== "PUT") return json({ error: "Missing upload ID." }, 400);
  const bot = params.get("bot") ?? "";
  const name = attachmentName(params.get("name") ?? "");
  const size = id ? byteCount(params.get("size")) : length;
  if (!name || name === "." || name === "..") return json({ error: "The file has no name." }, 400);
  if (!Number.isSafeInteger(size)) return json({ error: "The upload has no length." }, 411);
  if (size > FILE_MAX_BYTES) return json({ error: `${name} is over 1 GB.` }, 413);
  const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim();
  const mime = type && type.length <= 100 ? type : "application/octet-stream";
  if (id) return desk.changeUpload(id, { op: "start", bot, name, size, mime });
  if (size > SMALL_FILE_MAX_BYTES) return json({ error: "Use multipart upload for files over 25 MB." }, 413);
  if (!request.body || !(await desk.hasBot(bot))) return json({ error: `There is no bot named ${bot}.` }, 404);
  const key = attachmentKey(session.account, bot, name);
  const stored = await env.FILES.put(key, request.body.pipeThrough(new FixedLengthStream(size)), { httpMetadata: { contentType: mime } });
  const ref: AttachmentRef = { key, name, mime, size: stored?.size ?? size };
  return json(ref);
}

const INLINE = new Map([
  ...["image/png", "image/jpeg", "image/gif", "image/webp"].map((type) => [type, type] as const),
  ["text/plain", "text/plain; charset=utf-8"],
]);

function byteRange(range: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
  if (!match || (!match[1] && !match[2])) return undefined;
  const offset = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return offset > end ? null : { offset, length: end - offset + 1 };
}

async function attachment(request: Request, env: Env, key: string, session: SignedIn): Promise<Response> {
  const missing = () => json({ error: "not_found" }, 404);
  if (!env.FILES || !isAccountAttachment(key, session.account)) return missing();
  const name = key.slice(key.lastIndexOf("/") + 1);
  const preview = new URL(request.url).searchParams.has("preview");
  const range = request.headers.get("range");
  let part: ReturnType<typeof byteRange> = undefined;
  if (range) {
    const info = await env.FILES.head(key);
    if (!info) return missing();
    part = byteRange(range, info.size);
    if (part === null) return new Response(null, { status: 416, headers: { "content-range": `bytes */${info.size}` } });
  }
  const object = await env.FILES.get(key, part ? { range: part } : {});
  if (!object) return missing();
  const mime = object.httpMetadata?.contentType ?? "";
  const type = (preview && mediaType(name, mime)) || INLINE.get(mime);
  return new Response(object.body, {
    status: part ? 206 : 200,
    headers: {
      "content-type": type ?? "application/octet-stream",
      "content-disposition": `${type ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
      "content-length": String(part?.length ?? object.size),
      "accept-ranges": "bytes",
      etag: object.httpEtag,
      ...(part && { "content-range": `bytes ${part.offset}-${part.offset + part.length - 1}/${object.size}` }),
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
    },
  });
}

async function workspaceFile(env: Env, session: SignedIn, bot: string, url: URL): Promise<Response> {
  const path = url.searchParams.get("path") ?? "";
  const desk = deskOf(env, session.account);
  if (url.searchParams.has("ref")) {
    const found = await desk.watchFile(bot, path, url.searchParams.has("again"));
    return json(found, "key" in found ? 200 : "sending" in found ? 202 : 404);
  }
  const file = await desk.workspaceFile(bot, path);
  if ("key" in file) return redirect(`/v1/client/attachments/${encodeURIComponent(file.key)}`, []);
  const name = escapeHtml(path.slice(path.lastIndexOf("/") + 1) || path);
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title><style>
body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#fff;color:#1c1c1c;font:15px/1.5 system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:380px;padding:24px;text-align:center;overflow-wrap:anywhere}h1{margin:0;font-size:18px;font-weight:600}p{margin:6px 0 0;color:#525252}
</style></head><body><main><h1>Could not open ${name}</h1><p>${escapeHtml(file.error)}</p></main></body></html>`,
    {
      status: 404,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      },
    },
  );
}

/** A bot's picture. Its URL names the picture's hash, so it is cached for good and a replaced one 404s. */
async function botAvatar(env: Env, session: SignedIn, bot: string, hash: string): Promise<Response> {
  const picture = await deskOf(env, session.account).avatar(bot, hash);
  if (!picture) return json({ error: "not_found" }, 404);
  return new Response(picture.image, {
    headers: {
      "content-type": picture.type,
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
    },
  });
}

const refused = (answer: { error: string; conflict?: true }) => json(answer, answer.conflict ? 409 : 400);

/** The owner's library: read through the gateway, saved with a passkey the gateway checks, then fanned out to every bot
 * by the Desk. */
async function library(request: Request, env: Env, site: ClientSite, token: string, path: string): Promise<Response> {
  const method = request.method;
  const desk = () => deskOf(env, FOUNDER);
  if (path === "/v1/client/library" && method === "GET") {
    const tree = await env.GATEWAY.libraryTree(token);
    return "error" in tree ? refused(tree) : json({ ...tree, sync: await desk().librarySync() });
  }
  if (path === "/v1/client/library/file" && method === "GET") {
    const params = new URL(request.url).searchParams;
    const file = await env.GATEWAY.libraryFile(token, params.get("path") ?? "", params.get("sha") ?? "");
    return "error" in file ? refused(file) : json(file, 200, { "cache-control": "private, max-age=31536000, immutable" });
  }
  if (path === "/v1/client/library/save/options" && method === "POST") {
    const answer = await env.GATEWAY.librarySaveOptions(site, token, (await body(request)).change);
    return "error" in answer ? refused(answer) : json(answer);
  }
  if (path === "/v1/client/library/save" && method === "POST") {
    const b = await body(request);
    const saved = await env.GATEWAY.librarySave(site, token, String(b.challengeId ?? ""), b.response, b.change);
    return "error" in saved ? refused(saved) : json({ commit: saved.commit, sync: await desk().librarySaved(saved.commit) });
  }
  return json({ error: "not_found" }, 404);
}

const answered = <T extends object>(answer: T | { error: string }) => ("error" in answer ? json(answer, 400) : json(answer));

/** The account's model sign-ins, kept sealed in the gateway's Vault: nothing here ever holds or answers a secret. */
async function models(request: Request, env: Env, token: string, path: string): Promise<Response> {
  const method = request.method;
  if (path === "/v1/client/models" && method === "GET") return answered(await env.GATEWAY.modelSettings(token));
  const b = method === "POST" ? await body(request) : {};
  const provider = b.provider === "openai" ? "openai" : b.provider === "anthropic" ? "anthropic" : null;
  if (path === "/v1/client/models/keys" && method === "POST" && provider) return answered(await env.GATEWAY.addModelKey(token, provider, String(b.value ?? "")));
  if (path === "/v1/client/models/signin" && method === "POST" && provider) {
    const step = typeof b.finish === "string" ? { finish: b.finish } : { start: true as const };
    return answered(await env.GATEWAY.addModelSignIn(token, provider, step));
  }
  if (path === "/v1/client/models/use" && method === "POST" && provider) {
    const bot = typeof b.bot === "string" && b.bot ? b.bot : null;
    const login = typeof b.login === "string" && b.login ? b.login : null;
    return answered(await env.GATEWAY.useModelLogin(token, bot, provider, login));
  }
  const login = /^\/v1\/client\/models\/(ml_[A-Za-z0-9_-]+)$/.exec(path);
  if (login && method === "DELETE") return answered(await env.GATEWAY.removeModelLogin(token, login[1]!));
  return json({ error: "not_found" }, 404);
}

export async function clientRoute(request: Request, env: Env, path: string): Promise<Response> {
  const site = clientSite(env);
  if (!site) return json({ error: "the client is not configured" }, 503);
  const method = request.method;
  if (method !== "GET" && !fromClient(request, site)) return json({ error: "not from the client's page" }, 403);

  if ((path === "/v1/client/signin" || path === "/v1/client/signin/callback") && method === "GET") return google(request, env, site, path);
  if (path === "/v1/client/signin/methods" && method === "GET") return json(await env.GATEWAY.signInMethods());
  if (path === "/v1/client/enroll/options" && method === "POST") {
    const answer = await env.GATEWAY.clientEnrollOptions(site, String((await body(request)).code ?? ""));
    return "error" in answer ? json(answer, 400) : json(answer);
  }
  if (path === "/v1/client/enroll" && method === "POST") {
    const b = await body(request);
    return signedIn(await env.GATEWAY.clientEnroll(site, String(b.challengeId ?? ""), b.response, device(b.device)));
  }
  if (path === "/v1/client/session/options" && method === "POST") {
    const answer = await env.GATEWAY.clientSignInOptions(site);
    return "error" in answer ? json(answer, 400) : json(answer);
  }
  if (path === "/v1/client/session" && method === "POST") {
    const b = await body(request);
    return signedIn(await env.GATEWAY.clientSignIn(site, String(b.challengeId ?? ""), b.response, device(b.device)));
  }

  if (path === "/v1/client/app/session" && method === "POST") {
    const b = await body(request);
    return signedIn(await env.GATEWAY.appSession(String(b.code ?? ""), String(b.verifier ?? ""), device(b.device)));
  }

  const token = sessionToken(request);
  const session = token ? await clientDevice(env.GATEWAY, token) : null;
  if (!token || !session) return signedOut();
  const desk = () => deskOf(env, session.account);

  if (path === "/v1/client/session" && method === "DELETE") {
    await desk().signedOut(session.session);
    await env.GATEWAY.clientSignOut(token);
    return json({ ok: true }, 200, { "set-cookie": CLEARED });
  }
  if (path === "/v1/client/app/code" && method === "POST") return answered(await env.GATEWAY.appCode(token, String((await body(request)).challenge ?? "")));
  if (path === "/v1/client/me" && method === "GET") return json({ device: session.device, library: session.account === FOUNDER });
  if (path.startsWith("/v1/client/library")) {
    if (session.account !== FOUNDER) return json({ error: "The skills library is the owner's alone for now." }, 403);
    return library(request, env, site, token, path);
  }
  if (path.startsWith("/v1/client/models")) return models(request, env, token, path);
  if (path === "/v1/client/quick-reply" && method === "POST") {
    const input = await body(request);
    if (input.account !== session.account) return json({ error: "This chat belongs to another account." }, 409);
    const reply = quickReply(input);
    if (!reply) return json({ error: "Check the message and where to send it." }, 400);
    const result = await desk().quickReply(reply);
    return "error" in result ? json(result, 409) : json(result);
  }
  if (path === "/v1/client/inbox" && method === "GET") {
    const params = new URL(request.url).searchParams;
    const before = Number(params.get("before"));
    return json(await desk().inbox(Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER, params.get("filter") === "actions"));
  }
  if ((path === "/v1/client/announcement" || path === "/v1/client/announcements") && method === "GET") {
    const on = new URL(request.url).searchParams.get("on") === "ios" ? "ios" : "web";
    return answered(await (path.endsWith("s") ? env.GATEWAY.announcements(token, on) : env.GATEWAY.announcement(token, on)));
  }
  if (path === "/v1/client/announcement/away" && method === "POST") {
    const { id } = await body(request);
    return Number.isSafeInteger(id) ? answered(await env.GATEWAY.putAnnouncementAway(token, id as number)) : json({ error: "Missing announcement." }, 400);
  }
  const announced = /^\/v1\/client\/announcement\/images\/([^/]+)$/.exec(path);
  if (announced && method === "GET") return (env.FILES && (await announcementImage(env.FILES, announced[1]!))) || json({ error: "not_found" }, 404);
  if (path === "/v1/client/machines" && method === "GET") return answered(await env.GATEWAY.clientMachineOptions(token));
  if (path === "/v1/client/plan" && method === "GET") {
    const { createdAt, filesBytes } = await desk().accountData();
    return answered(await env.GATEWAY.plan(token, createdAt, filesBytes));
  }
  if (path === "/v1/client/plan/billing" && method === "POST") {
    const { what } = await body(request);
    return answered(await env.GATEWAY.billingLink(token, `${site.origin}/billing`, what === "manage" ? what : "plus"));
  }
  if (path === "/v1/client/plan/extra" && method === "POST") {
    const { usd } = await body(request);
    return answered(await env.GATEWAY.setExtraHours(token, Number(usd)));
  }
  const setup = /^\/v1\/client\/bots\/([^/]+)\/abilities\/([a-z0-9-]+)\/setup$/.exec(path);
  if (setup && method === "POST") {
    const b = await body(request);
    const target = typeof b.target === "string" && b.target.length > 0 && b.target.length <= 400 ? b.target : null;
    const asked = await desk().askSetup(decodeURIComponent(setup[1]!), setup[2]!, target, b.run === true);
    return "error" in asked ? json(asked, 400) : json(asked);
  }
  const connector = /^\/v1\/client\/bots\/([^/]+)\/connectors\/([a-z][a-z0-9-]{0,39})$/.exec(path);
  if (connector && method === "POST") {
    const bot = decodeURIComponent(connector[1]!);
    const id = connector[2]!;
    const object = desk();
    const c = (await object.info(bot))?.connections?.find((c) => c.id === id);
    if (!c) return json({ error: "Connector not found." }, 404);
    const b = await body(request);
    const invalid = () => json({ error: "Check this connector’s settings and try again." }, 400);
    const changed = () => json({ error: "This connection changed. Reopen it and try again." }, 409);
    if (c.address) {
      if (b.op !== "connect" && b.op !== "remove" && !(b.op === "toggle" && typeof b.enabled === "boolean")) return invalid();
      await object.connectorEdited(bot, id, b.op, b.op === "connect" || b.enabled === true);
      return json(await object.info(bot));
    }
    const active = c.proposal;
    if (b.op === "approve" || b.op === "decline" || b.op === "revoke") {
      if (active?.provider !== "api" || c.pending || JSON.stringify(b.definition) !== JSON.stringify(active.definition)) return changed();
      const expansion = c.expansion ?? null;
      const revoke = b.op === "revoke";
      if (revoke ? expansion || typeof b.key !== "string" : !expansion || JSON.stringify(b.expansion) !== JSON.stringify(expansion)) return changed();
      const next = revoke ? revokeAccess(active, String(b.key)) : b.op === "approve" ? expansion : active;
      if (!next) return invalid();
      if (b.op !== "decline") {
        const { reason, ...recipe } = next;
        const { reason: oldReason, ...previous } = active;
        const secret = suppliedSecrets(next.definition, revoke ? {} : b.secret);
        const saved = new Set(credentialFields(active.definition).map(f => f.key));
        const missing = credentialFields(next.definition).filter(f => !saved.has(f.key));
        if (!secret || missing.length !== Object.keys(secret).length || missing.some(f => !secret[f.key])) return invalid();
        const result = await env.GATEWAY.editConnector(token, bot, id, { op: "connect", previous, recipe, secret });
        if ("error" in result) return json(result, 400);
      }
      if (!await object.updateAccess(bot, id, active, expansion, next)) return changed();
      return json(await object.info(bot));
    }
    let edit: ConnectorEdit;
    if (b.op === "connect" && active && b.provider === c.provider && JSON.stringify(b.operations) === JSON.stringify(active.operations)
      && JSON.stringify(b.definition) === JSON.stringify(active.definition)) {
      const { reason: _, ...recipe } = active;
      if (recipe.provider === "api" || recipe.provider === "env") {
        const secret = suppliedSecrets(recipe.definition, b.secret);
        if (!secret || !Object.keys(secret).length || (c.pending && credentialFields(recipe.definition).some(f => !secret[f.key]))) return invalid();
        edit = { op: "connect", recipe, secret, ...(!c.pending && { previous: recipe }) };
      } else {
        if (typeof b.secret !== "string" || !/^[!-~]{8,4096}$/.test(b.secret)) return invalid();
        edit = { op: "connect", recipe, secret: b.secret };
      }
    } else if (b.op === "remove" && c.proposal) edit = { op: "remove" };
    else if (b.op === "toggle" && !c.pending && typeof b.enabled === "boolean") edit = { op: "toggle", enabled: b.enabled };
    else return invalid();
    const result = await env.GATEWAY.editConnector(token, bot, id, edit);
    if ("error" in result) return json(result, 400);
    await object.connectorEdited(bot, id, edit.op, edit.op === "connect" || (edit.op === "toggle" && edit.enabled));
    return json(await object.info(bot));
  }
  const composer = /^\/v1\/client\/bots\/([^/]+)\/composer$/.exec(path);
  if (composer && method === "GET") {
    const offers = await desk().composer(decodeURIComponent(composer[1]!));
    return offers ? json(offers) : json({ error: "Bot not found." }, 404);
  }
  const info = /^\/v1\/client\/bots\/([^/]+)\/info$/.exec(path);
  if (info && (method === "GET" || method === "POST")) {
    const scope = decodeURIComponent(info[1]!);
    const object = desk();
    if (method === "POST") {
      const b = await body(request);
      const op = (b.change as { op?: unknown } | null | undefined)?.op;
      const namesOne = op === "undo" || op === "remove";
      if (typeof b.request !== "string" || (typeof b.base !== "number" && !(namesOne && b.base === undefined))) return json({ error: "Missing request or revision." }, 400);
      const result = await object.save(scope, b.request, b.change, b.base);
      if (result.error) return json({ error: result.error }, 400);
    }
    const settings = await object.info(scope);
    return settings ? json(settings) : json({ error: "Bot not found." }, 404);
  }
  if (path === "/v1/client/slack" && method === "GET") return answered(await env.GATEWAY.slackLinks(token));
  if (path === "/v1/client/slack" && method === "POST") return answered(await env.GATEWAY.slackLink(token, String((await body(request)).refreshToken ?? "")));
  const repos = /^\/v1\/client\/github\/(\d+)\/repos$/.exec(path);
  if (repos && method === "GET") return answered(await env.GATEWAY.githubRepos(token, Number(repos[1])));
  const botRepos = /^\/v1\/client\/bots\/([^/]+)\/github\/(\d+)\/repos$/.exec(path);
  if (botRepos && method === "GET") return answered(await env.GATEWAY.githubRepos(token, Number(botRepos[2]), decodeURIComponent(botRepos[1]!)));
  const coding = /^\/v1\/client\/bots\/([^/]+)\/github\/coding$/.exec(path);
  if (coding && method === "POST") {
    const bot = decodeURIComponent(coding[1]!);
    if (bot === "*" || !(await desk().composer(bot))?.active.includes("coding")) return json({ error: "Enable Coding for this bot first." }, 400);
    const { repo, id, plan } = await body(request);
    if (!plan) return answered(await env.GATEWAY.githubCoding(token, bot, String(repo), Number(id), null));
    if (typeof plan !== "object" || !("state" in plan && plan.state === "enable" && "branch" in plan && typeof plan.branch === "string" &&
      "protect" in plan && typeof plan.protect === "boolean" && "settings" in plan && typeof plan.settings === "boolean")) {
      return json({ error: "Check repository settings first." }, 400);
    }
    return answered(await env.GATEWAY.githubCoding(token, bot, String(repo), Number(id), {
      state: "enable", branch: plan.branch, protect: plan.protect, settings: plan.settings, ...("refresh" in plan && plan.refresh === true && { refresh: true }),
    }));
  }
  const github = /^\/v1\/client\/bots\/([^/]+)\/github$/.exec(path);
  if (github) {
    const bot = decodeURIComponent(github[1]!);
    const object = desk();
    if (bot === "*" || !(await object.info(bot))) return json({ error: "Bot not found." }, 404);
    if (method === "GET") {
      const params = new URL(request.url).searchParams;
      const linked = env.GATEWAY.githubLinks(token, bot, params.has("app"));
      if (params.has("identity")) return answered(await linked);
      const [links, connection] = await Promise.all([linked, env.GATEWAY.githubConnection(token, bot)]);
      if ("error" in links) return json(links, 400);
      if (connection && "error" in connection) return json(connection, 400);
      return json({ ...links, connection });
    }
    if (method === "POST") {
      const { login } = await body(request);
      if (typeof login !== "string" || !login) return json({ error: "Choose a GitHub account." }, 400);
      const selected = await env.GATEWAY.githubSelect(token, bot, login);
      if ("error" in selected) return json(selected, 400);
      await object.connectionChanged(bot, { id: "github", provider: "github", label: githubLabel(selected.login, selected.count) }, "github");
      return json(await object.info(bot));
    }
    if (method === "PUT") {
      const { installation, repos: picks, login } = await body(request);
      const done = await env.GATEWAY.githubAttach(token, bot, Number(installation), Array.isArray(picks) ? picks : [], typeof login === "string" ? login : undefined);
      if ("error" in done) return json(done, 400);
      await object.connectionChanged(bot, { id: "github", provider: "github", label: githubLabel(done.label, done.repos.length) }, "github");
      return json(await object.info(bot));
    }
    if (method === "DELETE") {
      const removed = await env.GATEWAY.githubDetach(token, bot);
      if ("error" in removed) return json(removed, 400);
      await object.connectionChanged(bot, null, "github");
      return json(await object.info(bot));
    }
  }
  const googleRoute = /^\/v1\/client\/bots\/([^/]+)\/google$/.exec(path);
  if (googleRoute) {
    const bot = decodeURIComponent(googleRoute[1]!);
    const object = desk();
    if (bot === "*" || !(await object.info(bot))) return json({ error: "Bot not found." }, 404);
    if (method === "GET") {
      const params = new URL(request.url).searchParams;
      const [links, connection] = await Promise.all([env.GATEWAY.googleLinks(token, bot, params.get("products")?.split(","), params.has("app")), env.GATEWAY.googleConnection(token, bot)]);
      if ("error" in links) return json(links, 400);
      if (connection && "error" in connection) return json(connection, 400);
      return json({ ...links, connection });
    }
    if (method === "PUT") {
      const { subject, products } = await body(request);
      const done = await env.GATEWAY.googleAttach(token, bot, String(subject), Array.isArray(products) ? products : []);
      if ("error" in done) return json(done, 400);
      await object.connectionChanged(bot, { id: "google", provider: "google", label: googleLabel(done.label, done.products) }, "google");
      return json(await object.info(bot));
    }
    if (method === "DELETE") {
      const removed = await env.GATEWAY.googleDetach(token, bot);
      if ("error" in removed) return json(removed, 400);
      await object.connectionChanged(bot, null, "google");
      return json(await object.info(bot));
    }
  }
  const slack = /^\/v1\/client\/bots\/([^/]+)\/slack(\/can-ask)?$/.exec(path);
  if (slack) {
    const bot = decodeURIComponent(slack[1]!);
    const object = desk();
    const settings = await object.info(bot);
    if (!settings || bot === "*") return json({ error: "Bot not found." }, 404);
    if (slack[2] && method === "PUT") {
      const canAsk = principals((await body(request)).canAsk);
      if (!canAsk) return json({ error: "List people as Slack member IDs, such as U0123ABCD, with a name each." }, 400);
      const set = await object.setCanAsk(bot, "slack", canAsk);
      return "error" in set ? json(set, 409) : json(await object.info(bot));
    }
    if (!slack[2] && method === "PUT") {
      return answered(await env.GATEWAY.slackLink(token, String((await body(request)).refreshToken ?? ""), bot));
    }
    if (!slack[2] && method === "POST") {
      const profile = settings.items.find((i) => i.kind === "profile")?.body as { name?: string } | undefined;
      const { team, app } = await body(request);
      return answered(await env.GATEWAY.slackAttach(token, bot, profile?.name ?? bot, String(team ?? ""), app === true));
    }
    if (!slack[2] && method === "DELETE") {
      const removed = await env.GATEWAY.slackDetach(token, bot);
      if ("error" in removed) return json(removed, 400);
      await object.connectionChanged(bot, null, "slack");
      return json(await object.info(bot));
    }
  }
  const history = /^\/v1\/client\/bots\/([^/]+)\/messages$/.exec(path);
  if (history && method === "GET") {
    const params = new URL(request.url).searchParams;
    const before = Number(params.get("before"));
    const limit = Number(params.get("limit") ?? 50);
    const tab = params.get("tab");
    const messages = await desk().history(
      decodeURIComponent(history[1]!),
      tab,
      Number.isSafeInteger(before) && before > 0 ? before : null,
      Number.isSafeInteger(limit) ? limit : 50,
    );
    return json({ messages });
  }
  const sessions = /^\/v1\/client\/bots\/([^/]+)\/sessions(?:\/([^/]+))?$/.exec(path);
  if (sessions && method === "GET") {
    const bot = decodeURIComponent(sessions[1]!);
    if (sessions[2]) {
      const tab = await desk().sessionTab(bot, decodeURIComponent(sessions[2]));
      return tab ? json({ tab }) : json({ error: "not_found" }, 404);
    }
    const params = new URL(request.url).searchParams;
    return json(await desk().sessions(bot, params.get("list") === "runs" ? "runs" : "history", params.get("before"), (params.get("q") ?? "").slice(0, 200)));
  }
  const turn = /^\/v1\/client\/turns\/([^/]+)\/transcript$/.exec(path);
  if (turn && method === "GET") {
    const steps = await desk().transcript(decodeURIComponent(turn[1]!));
    return steps === null ? json({ error: "not_found" }, 404) : json({ steps });
  }
  if (path === "/v1/client/github/owner" && method === "GET") {
    const owner = await env.GATEWAY.githubOwner(token);
    return owner && "error" in owner ? json(owner, 400) : json({ login: owner?.login ?? null });
  }
  const ownerLink = /^\/v1\/client\/bots\/([^/]+)\/github\/owner$/.exec(path);
  if (ownerLink && method === "POST") return answered(await env.GATEWAY.githubOwnerLink(token, decodeURIComponent(ownerLink[1]!), (await body(request)).app === true));
  const card = /^\/v1\/client\/cards\/([^/]{1,300})$/.exec(path);
  if (card && method === "POST") {
    const id = decodeURIComponent(card[1]!);
    const b = await body(request);
    const action = String(b.action ?? "");
    const params = (b.params && typeof b.params === "object" ? b.params : {}) as Record<string, unknown>;
    if (action === "approved" || action === "bucky.connector") return json({ error: "Review this pull request on GitHub." }, 400);
    const done = await desk().cardAction(id, action, params);
    return "error" in done ? json(done, 400) : json(done);
  }
  if (path === "/v1/client/push" && method === "GET") return json({ key: env.VAPID_PRIVATE_KEY ? env.VAPID_PUBLIC_KEY ?? null : null, apple: appleKey(env) !== null });
  if (path === "/v1/client/push" && method === "POST") {
    const { subscription, apple } = await body(request);
    const to = apple ? appleDevice(apple) : pushSubscription(subscription);
    if (!to) return json({ error: "That is not a push subscription." }, 400);
    await desk().subscribe(to, session);
    return json({ ok: true, endpoint: to.endpoint });
  }
  if (path === "/v1/client/push" && method === "DELETE") {
    await desk().unsubscribe(String((await body(request)).endpoint ?? ""));
    return json({ ok: true });
  }
  if (path === "/v1/client/notifications" && (method === "GET" || method === "PUT")) {
    if (method === "PUT") {
      const change = await body(request);
      await desk().notify(Object.fromEntries(NOTIFICATIONS.filter((kind) => typeof change[kind] === "boolean").map((kind) => [kind, change[kind]])));
    }
    return json(await desk().notifications(session.session));
  }
  if (path === "/v1/client/uploads" && ["PUT", "POST", "DELETE"].includes(method)) return upload(request, env, session);
  if (path.startsWith("/v1/client/attachments/") && method === "GET") return attachment(request, env, decodeURIComponent(path.slice("/v1/client/attachments/".length)), session);
  const file = /^\/v1\/client\/bots\/([^/]+)\/file$/.exec(path);
  if (file && method === "GET") return workspaceFile(env, session, decodeURIComponent(file[1]!), new URL(request.url));
  const avatar = /^\/v1\/client\/bots\/([^/]+)\/avatar\/([0-9a-f]{24})$/.exec(path);
  if (avatar && method === "GET") return botAvatar(env, session, decodeURIComponent(avatar[1]!), avatar[2]!);
  const watched = /^\/v1\/client\/bots\/([^/]+)\/screen$/.exec(path);
  if (watched && method === "POST") {
    if (!fromClient(request, site)) return json({ error: "not from the client's page" }, 403);
    const opened = await desk().openScreen(decodeURIComponent(watched[1]!));
    return json(opened, "error" in opened ? 409 : 200);
  }
  const pair = method === "GET" ? ticketed(env, path) : null;
  if (pair) {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
    if (!fromClient(request, site)) return json({ error: "not from the client's page" }, 403);
    return pair.fetch(new Request(request, { headers: new Headers({ upgrade: "websocket", "x-side": "device", "x-account": session.account }) }));
  }
  if ((path === "/v1/client/connect" || path === "/v1/client/computer") && method === "GET") {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
    if (!fromClient(request, site)) return json({ error: "not from the client's page" }, 403);
    const headers = new Headers({ upgrade: "websocket", "x-client-session": token, "x-client-id": session.session });
    return desk().fetch(new Request(request, { headers }));
  }
  return json({ error: "not_found" }, 404);
}

const GOOGLE_NAMES: Record<string, string> = { gmail: "Gmail", calendar: "Calendar", drive: "Drive" };

function googleLabel(email: string, products: string[]): string {
  return `Google ${email}: ${products.map((p) => GOOGLE_NAMES[p] ?? p).join(", ")}`;
}

/** People who may ask a bot through Slack, by member id; null when any is malformed. */
function principals(value: unknown): { id: string; name: string }[] | null {
  if (!Array.isArray(value) || value.length > 50) return null;
  const out: { id: string; name: string }[] = [];
  for (const v of value) {
    const { id, name } = (v ?? {}) as { id?: unknown; name?: unknown };
    if (typeof id !== "string" || !/^[UW][A-Z0-9]{1,20}$/.test(id) || typeof name !== "string" || !name.trim() || name.length > 80) return null;
    if (!out.some((p) => p.id === id)) out.push({ id, name: name.trim() });
  }
  return out;
}
