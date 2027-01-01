import { keepImage } from "../../../services/gateway/src/announcementImages";
import type { AnnouncementView } from "../../../services/gateway/src/announcementView";
import { deskOf } from "../../../services/chat/src/desk";
import type { Env } from "../../../services/chat/src/env";
import worker from "../../../services/chat/src/index";

export { ChatRpc, Companion, Desk, Screen, Terminal } from "../../../services/chat/src/index";

/** What each service's own page leads back with, and what the gateway would have done by then. */
const SERVICES: Record<string, { name: string; back?: Record<string, string>; allow?: (env: Env, bot: string) => Promise<unknown> }> = {
  google: { name: "Google", back: { google: "g-1" } },
  github: { name: "GitHub", back: { github: "77" }, allow: signIn },
  "github/owner": { name: "GitHub", allow: signIn },
  chatgpt: { name: "ChatGPT" },
  slack: { name: "Slack", allow: (env, bot) => deskOf(env, "owner").connectionChanged(bot as never, { id: "slack", provider: "slack", label: "Garden Co" }, "slack") },
};

async function signIn(env: Env): Promise<void> {
  await (env.GATEWAY as unknown as { signOwnerIn: (login: string) => Promise<void> }).signOwnerIn("ana-codes");
  await deskOf(env, "owner").ownerSignedIn("github", "ana-codes");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const response = slowly(await answer(ofSafari(request), env));
    return request.headers.get("user-agent")?.includes("Safari/") ? forSafari(response) : response;
  },
};

/** A heavy file comes no faster than over a mobile network, so that one sees it come. */
function slowly(response: Response): Response {
  const length = Number(response.headers.get("content-length"));
  if (!response.body || length < 10 * 1024 * 1024) return response;
  const paced = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, out) {
      await new Promise((done) => setTimeout(done, chunk.byteLength / 4_000));
      out.enqueue(chunk);
    },
  });
  const { readable, writable } = new FixedLengthStream(length);
  void response.body.pipeThrough(paced).pipeTo(writable).catch(() => {});
  return new Response(readable, response);
}

/** Safari keeps no secure cookie of a page without https, so here they go by another name. */
function forSafari(response: Response): Response {
  const cookies = response.headers.getSetCookie();
  if (cookies.length === 0) return response;
  const headers = new Headers(response.headers);
  headers.delete("set-cookie");
  for (const cookie of cookies) headers.append("set-cookie", cookie.replace(/^__Host-/, "dev-").replace(/; ?Secure/i, ""));
  return new Response(response.body, { status: response.status, headers });
}

function ofSafari(request: Request): Request {
  const cookies = (request.headers.get("cookie") ?? "").split("; ");
  const ours = cookies.filter((cookie) => cookie.startsWith("dev-")).map((cookie) => cookie.replace("dev-", "__Host-"));
  if (ours.length === 0) return request;
  // Cookies know no port: another dev server on this machine may have left one of the same name, and the first one counts.
  const headers = new Headers(request.headers);
  headers.set("cookie", [...ours, ...cookies.filter((cookie) => !cookie.startsWith("dev-"))].join("; "));
  return new Request(request, { headers });
}

async function answer(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/__dev/notice") {
    await deskOf(env, "owner").notice(await request.json());
    return new Response(null, { status: 204 });
  }
  if (url.pathname === "/__dev/announcement") return announce(request, env);
  if (url.pathname === "/__dev/service") return service(url, env);
  if (url.pathname === "/__dev/google") return google(url);
  if (url.pathname === "/__dev/signin") return new Response(null, { status: 302, headers: { location: "/", "set-cookie": "__Host-session=cs_phone; Path=/; Secure; HttpOnly" } });
  if (url.pathname === "/__dev/approve") return approve(url, env);
  if (url.pathname === "/v1/client/signin") return toGoogle(await worker.fetch(request, env));
  const route = /^\/v1\/client\/bots\/([^/]+)\/(google|github|github\/owner|slack)$/.exec(url.pathname);
  const response = await worker.fetch(request, env);
  if (!route || !response.ok) return response;
  const found = (await response.json()) as Record<string, unknown>;
  for (const key of ["url", "connectUrl", "installUrl"]) {
    if (found[key]) found[key] = `${url.origin}/__dev/service?of=${route[2]}&bot=${route[1]}`;
  }
  return Response.json(found);
}

/** Tells everyone what the form says, with a new id each time; an empty form takes all of it back. */
async function announce(request: Request, env: Env): Promise<Response> {
  const form = await request.formData();
  const field = (name: string) => String(form.get(name) ?? "");
  const file = form.get("image");
  const kept = file instanceof File ? await keepImage(env.FILES!, file) : null;
  if (kept && "error" in kept) return new Response(kept.error, { status: 400 });
  const fake = env.GATEWAY as unknown as { announce(next: AnnouncementView | null): Promise<void> };
  await fake.announce(field("title") ? { id: Date.now(), title: field("title"), body: field("body"), image: kept?.image ?? null, details: field("details") || null, publishedAt: Number(field("at")) || Date.now() } : null);
  return new Response(null, { status: 204 });
}

/** Leads to our own page instead of Google's sign-in, with the state and the cookie of the real one. */
function toGoogle(response: Response): Response {
  const real = response.headers.get("location");
  if (!real) return response;
  const headers = new Headers(response.headers);
  headers.set("location", `/__dev/google?state=${encodeURIComponent(new URL(real).searchParams.get("state")!)}`);
  return new Response(null, { status: response.status, headers });
}

function google(url: URL): Response {
  const back = (code: string) => `/v1/client/signin/callback?${new URLSearchParams({ code, state: url.searchParams.get("state")! })}`;
  return page("Google", `<p><a href="${back("g-owner")}">Continue as the owner</a></p><p><a href="${back("g-stranger")}">Continue as somebody without an invite</a></p>`);
}

/** The gateway's page for a request that costs money, without the passkey. */
async function approve(url: URL, env: Env): Promise<Response> {
  const [id, session, decided] = ["ticket", "session", "decided"].map((name) => url.searchParams.get(name));
  if (!decided) return page("The gateway", `<p>$0.09 for a search.</p><p><a href="${url.href}&decided=approved">Approve</a></p><p><a href="${url.href}&decided=denied">Deny</a></p>`);
  await deskOf(env, "owner").notice({ kind: "decided", id: id!, status: decided as "approved" | "denied", session });
  return page("The gateway", `<p>This request is ${decided}.</p>`);
}

function page(name: string, body: string): Response {
  return new Response(
    `<!doctype html><meta name="viewport" content="width=device-width"><title>${name}</title><body style="font:17px system-ui;margin:20vh 32px"><h1>${name}, played by the dev server</h1>${body}`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

/** A service's page, played here. */
async function service(url: URL, env: Env): Promise<Response> {
  const { name, back = {}, allow } = SERVICES[url.searchParams.get("of")!]!;
  const bot = url.searchParams.get("bot")!;
  if (!url.searchParams.has("allow")) return page(name, `<p>Bucky wants to work with your account.</p><p><a href="${url.href}&allow">Allow</a></p>`);
  await allow?.(env, bot);
  return new Response(null, { status: 302, headers: { location: `bucky://connected?${new URLSearchParams({ bot, ...back })}` } });
}
