// tools: the owner's infrastructure as tools, for any Claude Code session on any of the owner's machines.
// A remote MCP server whose tools run Code Mode executions; every third-party call inside goes through the gateway.
//
//   POST /mcp    Authorization: Bearer <gateway machine token>, X-Session: <Claude Code session id, optional>
//                ->  the ToolSession for (owner, machine, session)  ->  one JSON-RPC answer
//
// Claude Code reaches this directly: a tool call is one round trip from its machine to Cloudflare plus the gateway's
// upstream call, and never passes through the chat.
//
// Every machine already holds its gateway token (its skills, land, and telemetry use it), and the gateway's passkey is
// what stops spending, so the token is the credential here too. `caller()` is the only code that reads a credential:
// everything past it sees a `Caller`. Moving to another credential later (signed per-session capabilities, a
// tenant's OAuth) changes this one function and how machines obtain the credential, nothing else.
import { CodemodeRuntime } from "@cloudflare/codemode";
import type { Env } from "./env";
import { type Caller, ToolSession } from "./session";

export { CodemodeRuntime, ToolSession };

/** The one owner today. Every `Caller` and every ToolSession name carries it, so a second owner later gets separate
 * objects by construction, with no data to move. */
export const OWNER = "owner";

/** Machine names by token hash, per isolate, for TOKEN_CACHE_MS: most tool calls skip the Ledger round trip that
 * `GatewayRpc.machineToken` costs. A revoked token keeps working here for at most that long. */
export const TOKEN_CACHE_MS = 60_000;
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The caller of one request, or the 401 to answer. The only place a credential is read.
 *
 * `X-Session` is sent by a cloud box, which writes each session's id into that session's MCP config. Interactive
 * Claude Code on the laptop sends none (Claude Code does not tell an MCP server its session id), so the machine's
 * interactive sessions share one ToolSession, and their executions stay apart by execution id. The session id is the
 * box's word, not signed: every session on a machine is the owner's and already holds the machine's token. */
export async function caller(request: Request, env: Env, now: number): Promise<Caller | Response> {
  // token = bearer ?? 401
  // machine = cached(sha256(token), now) ?? await env.GATEWAY.machineToken(token) ?? 401; cache it for TOKEN_CACHE_MS
  // session = header "x-session"; SESSION.test(session) ? session : null
  // return { owner: OWNER, machine, session, agent: "claude" }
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
    if (path !== "/mcp") return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });
    // GET (a server-initiated stream) and DELETE (ending a transport session) mean nothing to a stateless server.
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    // who = await caller(request, env, Date.now()); if Response return it
    // reply = await toolSession(env, who).mcp(await request.json(), who)
    // return reply ? json(reply) : new Response(null, { status: 202 })
    throw new Error("not implemented");
  },
} satisfies ExportedHandler<Env>;
