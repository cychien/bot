// The owner's chat client: sign-in with a passkey the gateway keeps, a session cookie, and the client's WebSocket to the
// Desk. Everything here answers 401 without a live session; the static shell the assets binding serves holds no data.
import type { ClientSite } from "../../gateway/src/contract";
import { desk } from "./desk";
import type { Env } from "./env";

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
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === SESSION_COOKIE) return value.join("=") || null;
  }
  return null;
}

function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`;
}

const CLEARED = `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;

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

export async function clientRoute(request: Request, env: Env, path: string): Promise<Response> {
  const site = clientSite(env);
  if (!site) return json({ error: "the client is not configured" }, 503);
  const method = request.method;
  if (method !== "GET" && !fromClient(request, site)) return json({ error: "not from the client's page" }, 403);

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

  const token = sessionToken(request);
  const session = token ? await env.GATEWAY.clientSession(token) : null;
  if (!token || !session) return signedOut();

  if (path === "/v1/client/session" && method === "DELETE") {
    await env.GATEWAY.clientSignOut(token);
    return json({ ok: true }, 200, { "set-cookie": CLEARED });
  }
  if (path === "/v1/client/me" && method === "GET") return json({ device: session.device });
  const history = /^\/v1\/client\/bots\/([^/]+)\/messages$/.exec(path);
  if (history && method === "GET") {
    const params = new URL(request.url).searchParams;
    const before = Number(params.get("before"));
    const limit = Number(params.get("limit") ?? 50);
    const messages = await desk(env).history(decodeURIComponent(history[1]!), Number.isSafeInteger(before) && before > 0 ? before : null, Number.isSafeInteger(limit) ? limit : 50);
    return json({ messages });
  }
  if (path === "/v1/client/connect" && method === "GET") {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
    if (!fromClient(request, site)) return json({ error: "not from the client's page" }, 403);
    const headers = new Headers(request.headers);
    headers.delete("cookie");
    headers.set("x-client-session", token);
    return desk(env).fetch(new Request(request, { headers }));
  }
  return json({ error: "not_found" }, 404);
}
