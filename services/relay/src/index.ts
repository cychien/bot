// land-relay: turns GitHub's webhooks into the work land does with no agent, in real time, and queues the work that
// needs one for a runner. It holds no credential but the webhook secret: GitHub tokens and the check of a machine's
// token are the gateway's, asked over a service binding.
//
//   POST /github/webhook            GitHub -> verify -> RepoHub.deliver, answered 202 before any work; issues and pull
//                                   requests also go to the gateway, which hands them to the bots that may hear them
//   GET  /v1/inbox?wait=&limit=&repo=  a runner's long poll, under a machine token, for its own repositories
//   POST /v1/inbox/<id>/ack
//   POST /v1/inbox/<id>/release     {"not_before": <epoch seconds>}
//   POST /v1/inbox/<id>/renew
import { founderMachine } from "../../gateway/src/principal";
import { type Env, slug } from "./env";
import { RepoHub } from "./hub";
import { Inbox, MAX_WAIT_MS } from "./inbox";
import { parse, verify } from "./webhook";

export { Inbox, RepoHub };

const INBOX_NAME = "inbox";
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REPOS_LIMIT = 50;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/** The machine the bearer token names, by the gateway's own check, or the 401 to answer. */
async function machine(request: Request, env: Env): Promise<string | Response> {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  const name = match ? await founderMachine(env.GATEWAY, match[1]) : null;
  return name ?? json({ error: "unauthorized", message: "Send a machine token the gateway issued: Authorization: Bearer <token>." }, 401);
}

/** The webhooks that may set off a bot's rule; the gateway decides which bots, if any, hear of one. */
const RULE_EVENTS = new Set(["issues", "pull_request", "pull_request_review"]);

/** POST /github/webhook. A delivery is known by the hash of its signed body, not by its unsigned id header, so a replay
 * under a new id is still a duplicate. It is stored before the 202, so an accepted delivery is never lost; a failure to
 * store answers 500, which GitHub shows as a failed delivery to redeliver. */
async function webhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!env.GITHUB_WEBHOOK_SECRET) return json({ error: "not_configured", message: "GITHUB_WEBHOOK_SECRET is not set." }, 503);
  const raw = await request.arrayBuffer();
  if (!(await verify(env.GITHUB_WEBHOOK_SECRET, raw, request.headers.get("x-hub-signature-256")))) {
    return json({ error: "bad_signature" }, 401);
  }
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", raw)), (b) => b.toString(16).padStart(2, "0")).join("");
  const name = request.headers.get("x-github-event") ?? "";
  const text = new TextDecoder().decode(raw);
  if (RULE_EVENTS.has(name)) ctx.waitUntil(env.GATEWAY.githubEvent(name, digest, text).catch((e) => console.log(JSON.stringify({ "event.name": "relay.rule_event_failed", "relay.error": String(e) }))));
  const delivery = parse(name, digest, text);
  if (!delivery) return json({ ignored: true }, 202);
  await hub(env, delivery.repo).deliver(delivery, Date.now());
  return json({ accepted: slug(delivery.repo) }, 202);
}

/** The runner API. Every route first names the machine; the inbox is the owner's, so any of the owner's machines may
 * take any item.
 *
 *   GET  /v1/inbox?wait=<s>&limit=<n>&repo=<owner/name>...
 *                                       -> {"items": WireItem[]}; wait capped at MAX_WAIT_MS, limit 1..10, default 10; with
 *                                          repo (repeatable, case-insensitive), only items of those repositories
 *   POST /v1/inbox/<id>/ack             -> 204; 409 for a lease that is no longer the caller's; 404 for an unknown id
 *   POST /v1/inbox/<id>/release         -> 204; body {"not_before": <epoch seconds>}, 400 when it is not a number
 *   POST /v1/inbox/<id>/renew           -> 204; 409 once the lease ran out or another holds the item */
async function inbox(request: Request, env: Env, path: string): Promise<Response> {
  const who = await machine(request, env);
  if (who instanceof Response) return who;
  const box = inboxOf(env);
  if (path === "/v1/inbox" && request.method === "GET") {
    const url = new URL(request.url);
    const wait = Math.min(Math.max(Number(url.searchParams.get("wait") ?? "0") * 1000, 0), MAX_WAIT_MS);
    const asked = url.searchParams.get("limit");
    const limit = asked === null ? 10 : Math.min(Math.max(Math.trunc(Number(asked)) || 1, 1), 10);
    const repos = url.searchParams.getAll("repo");
    if (repos.length > REPOS_LIMIT || !repos.every((r) => REPO_NAME.test(r))) {
      return json({ error: "invalid_params", message: `repo must be <owner>/<name>, at most ${REPOS_LIMIT} of them.` }, 400);
    }
    return json({ items: await box.take(Number.isFinite(wait) ? wait : 0, limit, repos.length ? repos : null) });
  }
  const m = /^\/v1\/inbox\/([^/]+)\/(ack|release|renew)$/.exec(path);
  if (!m || request.method !== "POST") return json({ error: "not_found" }, 404);
  const id = decodeURIComponent(m[1]);
  let answer;
  if (m[2] === "ack") answer = await box.ack(id);
  else if (m[2] === "renew") answer = await box.renew(id);
  else {
    let body: Record<string, unknown> = {};
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return json({ error: "invalid_json", message: 'The body must be {"not_before": <epoch seconds>}.' }, 400);
    }
    if (typeof body.not_before !== "number" || !Number.isFinite(body.not_before)) return json({ error: "invalid_params", message: "not_before must be epoch seconds." }, 400);
    answer = await box.release(id, body.not_before * 1000);
  }
  if (answer === "applied") return new Response(null, { status: 204 });
  return answer === "stale" ? json({ error: "stale_lease" }, 409) : json({ error: "not_found" }, 404);
}

export function hub(env: Env, repo: { owner: string; name: string }): DurableObjectStub<RepoHub> {
  return env.REPO_HUB.get(env.REPO_HUB.idFromName(slug(repo).toLowerCase()));
}

export function inboxOf(env: Env): DurableObjectStub<Inbox> {
  return env.INBOX.get(env.INBOX.idFromName(INBOX_NAME));
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/github/webhook" && request.method === "POST") return webhook(request, env, ctx);
    if (path === "/v1/inbox" || path.startsWith("/v1/inbox/")) return inbox(request, env, path);
    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;
