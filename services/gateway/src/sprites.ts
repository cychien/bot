// A project Sprite's preview URLs go public through here: the switch needs the organization's own token (a token limited
// to one Sprite cannot change its URL settings), which only the gateway holds.
import type { Env } from "./env";
import type { Identity } from "./identity";
import { ledger, type MachineKind } from "./ledger";
import { recordCall } from "./telemetry";
import { AGENT_HEADER, SESSION_HEADER, json } from "./util";

export const SPRITES_API = "https://api.sprites.dev/v1";
export const SPRITES_API_BETA = "2026-12-01";
const CALL_TIMEOUT_MS = 30_000;

/** A project's or a bot's Sprite, which is also the name of its machine token. */
const PROJECT_SPRITE = /^(?:project|bot)-[a-z0-9](?:-?[a-z0-9])*$/;
/** Service names issued by services/box/src/preview/names.ts. */
const PREVIEW_SERVICE = /^[a-z0-9](?:-?[a-z0-9])*-pr-[1-9][0-9]{0,9}(?:-(?=.{1,16}$)[a-z](?:-?[a-z0-9])*)?$/;
const DRAFT_SERVICE = /^draft-[0-9a-f]{12}$/;
const LABEL_MAX = 63;

export type UrlAuth = "public" | "sprite";

export interface UrlAuthRequest {
  /** The Sprite the caller believes it is: refused unless it is the token's, so a misplaced token changes nothing. */
  sprite: string;
  service: string;
  auth: UrlAuth;
}

export function parseUrlAuth(body: unknown, botMachine?: string): UrlAuthRequest | string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "The body must be an object.";
  const { sprite, service, auth, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length) return `Unknown fields: ${Object.keys(rest).sort().join(", ")}.`;
  if (typeof sprite !== "string" || !(PROJECT_SPRITE.test(sprite) || (sprite === botMachine && /^[a-z0-9](?:-?[a-z0-9])*$/.test(sprite)))) {
    return "sprite must identify the caller's own Sprite.";
  }
  if (typeof service !== "string" || service.length > LABEL_MAX || !(PREVIEW_SERVICE.test(service) || DRAFT_SERVICE.test(service))) {
    return "service must be a PR or draft preview service.";
  }
  if (auth !== "public" && auth !== "sprite") return 'auth must be "public" or "sprite".';
  return { sprite, service, auth };
}

/** POST /v1/sprites/token, for a machine `client()` already named: the bot token of a project Sprite that has none,
 * issued to one of the owner's own machines so provisioning needs no trip to /admin. A Sprite's own token is refused,
 * so no project can mint another's identity, and an existing name is never reissued, so a live Sprite keeps its token. */
export async function spriteTokenRoute(request: Request, env: Env, caller: { kind: MachineKind; name: string }): Promise<Response> {
  const machine = caller.name;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json", message: "The body must be a JSON object." }, 400);
  }
  const { sprite, ...rest } = (typeof body === "object" && body !== null && !Array.isArray(body) ? body : { sprite: null }) as Record<string, unknown>;
  if (Object.keys(rest).length) return json({ error: "invalid_params", message: `Unknown fields: ${Object.keys(rest).sort().join(", ")}.` }, 400);
  if (typeof sprite !== "string" || !PROJECT_SPRITE.test(sprite)) {
    return json({ error: "invalid_params", message: "sprite must be a project's or a bot's Sprite: project-<name> or bot-<id>." }, 400);
  }
  if (caller.kind !== "owner") {
    return json({ error: "forbidden", message: `Only the owner's own machines issue Sprite tokens.` }, 403);
  }
  const book = ledger(env);
  if ((await book.tokens()).some((t) => t.name === sprite)) {
    return json({ error: "exists", message: `${sprite} already has a bot token; revoke it on /admin to issue a new one.` }, 409);
  }
  const token = await book.createToken(sprite);
  console.log(JSON.stringify({ event: "gateway.sprite_token_issued", sprite, by: machine }));
  return new Response(JSON.stringify({ sprite, token }), { status: 201, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/** POST /v1/sprites/url-auth, for a machine `client()` already named: sets one preview service's URL on the machine's
 * own Sprite, and on no other. */
export async function urlAuthRoute(request: Request, env: Env, ctx: ExecutionContext, caller: { kind: MachineKind; name: string; bot: string } | { kind: "bot"; who: Identity; apply: (data: UrlAuthRequest) => ReturnType<typeof setUrlAuth> }): Promise<Response> {
  const started = Date.now();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json", message: "The body must be a JSON object." }, 400);
  }
  const machine = "who" in caller ? (body as { sprite?: string } | null)?.sprite ?? "" : caller.name;
  const parsed = parseUrlAuth(body, caller.kind === "bot" ? machine : undefined);
  if (typeof parsed === "string") return json({ error: "invalid_params", message: parsed }, 400);
  if (caller.kind !== "project" && caller.kind !== "bot") {
    return json({ error: "forbidden", message: `${machine} is not a project Sprite's machine token, so it has no preview URLs.` }, 403);
  }
  if (parsed.sprite !== machine) {
    return json({ error: "wrong_sprite", message: `This bot token is ${machine}'s; ${parsed.sprite} needs a bot token named ${parsed.sprite}.` }, 403);
  }
  if (!("who" in caller) && !env.SPRITES_TOKEN) return json({ error: "not_configured", message: "The gateway has no SPRITES_TOKEN." }, 503);
  const answer = "who" in caller ? await caller.apply(parsed) : await setUrlAuth(env.SPRITES_TOKEN!, machine, parsed);
  recordCall(env, ctx, {
    machine,
    ...("who" in caller ? { account: caller.who.account, bot: caller.who.bot } : { bot: caller.bot }),
    session: request.headers.get(SESSION_HEADER),
    agent: request.headers.get(AGENT_HEADER),
    operation: `url-auth.${parsed.auth}`,
    provider: "sprites",
    subject: `${machine}/${parsed.service}`,
    via: "free",
    estimateUsd: 0,
    chargedUsd: null,
    ok: answer.status === 200,
    status: answer.status,
    started,
  });
  return json(answer.body, answer.status);
}

export async function setUrlAuth(token: string, sprite: string, request: UrlAuthRequest): Promise<{ status: number; body: unknown }> {
  let response: Response;
  try {
    response = await fetch(`${SPRITES_API}/sprites/${sprite}`, {
      method: "PUT",
      redirect: "manual",
      body: JSON.stringify({ url_settings: { services: { [request.service]: { auth: request.auth } } } }),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "sprites-api-beta": SPRITES_API_BETA },
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch (error) {
    return { status: 502, body: { error: "upstream_unreachable", message: `Sprites did not answer: ${String(error)}` } };
  }
  if (response.ok) {
    response.body?.cancel().catch(() => {});
    return { status: 200, body: { sprite, service: request.service, auth: request.auth } };
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    return { status: 502, body: { error: "upstream_unreachable", message: `Sprites broke off its answer: ${String(error)}` } };
  }
  if (response.status === 404 && text.includes("service_not_found")) {
    return { status: 404, body: { error: "service_not_found", message: `${sprite} has no service ${request.service}.` } };
  }
  // The body stays here: an upstream answer may echo the request, and the organization's token with it.
  console.log(JSON.stringify({ "event.name": "gateway.sprites_refused", sprite, status: response.status }));
  return { status: 502, body: { error: "upstream_error", message: `Sprites answered ${response.status}.` } };
}
