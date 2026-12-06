// tools: the owner's infrastructure as tools, for any Claude Code session on any of the owner's machines.
// A remote MCP server whose tools run Code Mode executions; every third-party call inside goes through the gateway.
//
//   POST /mcp    Authorization: Bearer <bot token>, X-Session: <Claude Code session id, optional>
//                ->  the ToolSession for (owner, machine, session)  ->  one JSON-RPC answer
//
// Claude Code reaches this directly: a tool call is one round trip from its machine to Cloudflare plus the gateway's
// upstream call, and never passes through the chat.
//
// The bot token is the only credential: every machine already holds it (its skills, land, and telemetry use it), and
// the gateway's passkey is what stops spending. `caller()` is the only code that reads it; everything past it sees a
// `Caller`. Moving to another credential later (a tenant's OAuth) changes this one function, nothing else.
import type { Env } from "./env";
import { type Caller, ToolSession } from "./session";

export { CodemodeRuntime } from "@cloudflare/codemode";
export { ToolSession };

/** The one owner today. Every `Caller` and every ToolSession name carries it, so a second owner later gets separate
 * objects by construction, with no data to move. */
export const OWNER = "owner";

/** Machine names by token hash, per isolate, for TOKEN_CACHE_MS: most tool calls skip the Ledger round trip that
 * `GatewayRpc.machineToken` costs. A revoked token keeps working here for at most that long. */
export const TOKEN_CACHE_MS = 60_000;
export const SESSION_HEADER = "x-session";
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The caller of one request, or the 401 to answer. The only place a credential is read.
 *
 * `X-Session` is sent by a project Sprite's box, which writes each session's id into that session's MCP config.
 * Interactive Claude Code sends none (Claude Code does not tell an MCP server its session id), so `session` is null and
 * the machine's interactive sessions share one ToolSession, their executions apart by execution id. The session id is
 * the box's word, not signed: every session on a machine is the owner's and already holds the machine's bot token. */
export async function caller(request: Request, env: Env, now: number): Promise<Caller | Response> {
  // token = bearer ?? 401
  // machine = cached(sha256(token), now) ?? await env.GATEWAY.machineToken(token) ?? 401; cache it for TOKEN_CACHE_MS
  // session = request.headers.get(SESSION_HEADER); session !== null && SESSION.test(session) ? session : null
  // return { owner: OWNER, machine, session }
  throw new Error("not implemented");
}

/** The caller's ToolSession: its session's own, or the machine's shared one for interactive sessions. No location
 * hint: an object is made at the colo of its first request, which is the nearest to the machine that uses it (the
 * laptop's in Asia, a Sprite's in Virginia), and a Durable Object never moves afterwards. */
export function toolSession(env: Env, who: Caller): DurableObjectStub<ToolSession> {
  const name = who.session ? `${who.owner}:${who.machine}:${who.session}` : `${who.owner}:${who.machine}`;
  return env.SESSIONS.get(env.SESSIONS.idFromName(name));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path !== "/mcp") return Response.json({ error: "not_found" }, { status: 404 });
    // GET (a server-initiated stream) and DELETE (ending a transport session) mean nothing to a stateless server.
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    // who = await caller(request, env, Date.now()); if Response return it
    // reply = await toolSession(env, who).answerMcp(await request.json(), who)
    // return reply ? Response.json(reply) : new Response(null, { status: 202 })
    throw new Error("not implemented");
  },
} satisfies ExportedHandler<Env>;
