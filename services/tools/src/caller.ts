// Who is calling: the bot token is the only credential. Every machine already holds it (its skills, land, and telemetry
// use it), and the gateway's passkey is what stops spending. `caller()` is the only code that reads it; everything past
// it sees a `Caller`. Moving to another credential later (a tenant's OAuth) changes this one function, nothing else.
import { resolveBot } from "../../gateway/src/principal";
import { getAgentByName } from "agents";
import type { Env } from "./env";
import type { Caller, ToolSession } from "./session";

export const TOKEN_CACHE_MS = 60_000;
export const SESSION_HEADER = "x-session";
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const machines = new Map<string, { owner: string; machine: string; until: number }>();

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function unauthorized(): Response {
  return Response.json({ error: "unauthorized" }, { status: 401, headers: { "www-authenticate": "Bearer" } });
}

/** The caller of one request, or the 401 to answer. The only place a credential is read.
 *
 * `X-Session` is sent by a project Sprite's box, which writes each session's id into that session's MCP config.
 * Interactive Claude Code sends none (Claude Code does not tell an MCP server its session id), so `session` is null and
 * the machine's interactive sessions share one ToolSession, their executions apart by execution id. The session id is
 * the box's word, not signed: every session on a machine is the owner's and already holds the machine's bot token. */
export async function caller(request: Request, env: Env, now: number): Promise<Caller | Response> {
  const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return unauthorized();
  const credential = await sha256(token);
  let machine = machines.get(credential);
  if (!machine || machine.until <= now) {
    machines.delete(credential);
    const who = await resolveBot(env.GATEWAY, token);
    if (!who) return unauthorized();
    machine = { owner: who.account, machine: who.legacyMachine ?? who.bot, until: now + TOKEN_CACHE_MS };
    if (who.legacyMachine) {
      if (machines.size >= 5000) machines.delete(machines.keys().next().value!);
      machines.set(credential, machine);
    }
  }
  const session = request.headers.get(SESSION_HEADER);
  return { owner: machine.owner, machine: machine.machine, credential, session: session !== null && SESSION.test(session) ? session : null };
}

/** The caller's ToolSession: its session's own, or the credential's shared one for interactive sessions. No location
 * hint: an object is made at the colo of its first request, which is the nearest to the machine that uses it (the
 * laptop's in Asia, a Sprite's in Virginia), and a Durable Object never moves afterwards. */
export function toolSession(env: Env, who: Caller): Promise<DurableObjectStub<ToolSession>> {
  return getAgentByName(env.SESSIONS, sessionName(who));
}

export function sessionName(who: Caller): string {
  const shared = `${who.owner}:${who.machine}:${who.credential}`;
  return who.session ? `${shared}:${who.session}` : shared;
}
