// One paid-or-free call, decided once, whatever asked: the HTTP route (`POST /v1/<provider>/<op>` from a skill script)
// and the RPC (`GatewayRpc.call` from the tools) both end here, so there is one place a call is validated, priced,
// put before the ledger, run, charged, and counted. `execute()` in index.ts only parses the Request and answers with
// `httpAnswer`.
import type { CallOutcome, GrantView, OnBehalf, RpcCaller } from "./contract";
import type { Env } from "./env";
import { type GrantStatus, ledger } from "./ledger";
import { announce } from "./notices";
import { type GoogleApi, type Operation, OPERATIONS, type Provider, type Task, validate, WORKSPACE, type WorkspaceProduct } from "./operations";
import { googleEndpoints, rawMail } from "./connectors/google";
import { FOUNDER, legacyIdentity, type BotId } from "./identity";
import { vault } from "./vault";
import { recordCall } from "./telemetry";
import { canonical, json, sha256, unauthorized, usd } from "./util";

const DATAFORSEO_BASE = "https://api.dataforseo.com/v3";
const DATAFORSEO_OK = 20000;
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_ADS_VERSION = "v26";
export const PROVIDERS: Record<Provider, { label: string; secrets: (keyof Env)[] }> = {
  dataforseo: { label: "DataForSEO", secrets: ["DATAFORSEO_LOGIN", "DATAFORSEO_PASSWORD"] },
  google: { label: "Google", secrets: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REFRESH_TOKEN"] },
  gmail: { label: "Gmail", secrets: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] },
  calendar: { label: "Google Calendar", secrets: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] },
  drive: { label: "Google Drive", secrets: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] },
};
const TOKEN_MARGIN_MS = 60_000;
let googleToken: { refresh: string; value: string; expires: number } | null = null;

/** The upstream answer exactly as it came, which the HTTP route returns verbatim. Null unless the call ran. */
export interface Raw {
  text: string;
  contentType: string;
}

export interface Ran {
  outcome: CallOutcome;
  raw: Raw | null;
}

/** Where approve links point: the gateway's own origin (`GATEWAY_ORIGIN`), the one host the passkeys' RP ID covers, even
 * for a caller that reached the gateway at another host (its workers.dev name); else, unconfigured, the host it reached.
 * RPC calls have no Request, so they need GATEWAY_ORIGIN. */
export function origin(env: Env, request: Request | null): string {
  if (env.GATEWAY_ORIGIN) return env.GATEWAY_ORIGIN;
  if (request) return new URL(request.url).origin;
  throw new Error("not_configured: set GATEWAY_ORIGIN to the gateway's own origin");
}

/** Thrown when the provider's request was never sent, so nothing can have run. */
class NotSent extends Error {}

function describe(op: Operation, task: Task): string {
  const parts: string[] = [];
  if (Array.isArray(task.keywords)) {
    const keywords = task.keywords as string[];
    parts.push(`${keywords.length} ${keywords.length === 1 ? "keyword" : "keywords"} (${keywords.slice(0, 3).join(", ")}${keywords.length > 3 ? ", ..." : ""})`);
  }
  for (const key of ["keyword", "target", "limit", "depth", "language_code", "location_code"]) {
    if (key in task) parts.push(`${key} ${String(task[key])}`);
  }
  return `${op.name}: ${parts.join(", ")}`.slice(0, 400);
}

// A bound caller redeems its ticket by id: sending the same request again would only open another ticket.
function heldMessage(price: number, ticketUrl: string, grant: GrantStatus | null, ceiling: number | null, approveOrigin: string, bound: boolean): string {
  const one = `The user approves this one call (${usd(price)}) on its card in their chat app, or at ${ticketUrl}${bound ? "" : "; then rerun the same request"}.`;
  if (!grant) return `Needs the user's approval. ${one}`;
  if (ceiling !== null) return `Runs have reached the ${usd(ceiling)} the user allows them to spend in a day. ${one}`;
  if (grant.status === "pending") {
    return `This run's autonomous spending is not allowed yet. The user allows it once for the whole run at ${approveOrigin}/approve/grant/${grant.id}, or approves just this call. ${one}`;
  }
  if (grant.status === "active") {
    return `This run may spend ${usd(Math.max(grant.cap_usd - grant.spent_usd, 0))} more of the ${usd(grant.cap_usd)} the user allowed, and this call needs ${usd(price)}. ${one}`;
  }
  return `This run's spending grant has ended. ${one}`;
}

function view(grant: GrantStatus | null): GrantView | null {
  return grant && { id: grant.id, status: grant.status as GrantView["status"], capUsd: grant.cap_usd, spentUsd: grant.spent_usd };
}

function googleBase(api: GoogleApi, env: Env): string {
  if (api === "gmail" || api === "calendar" || api === "drive") return googleEndpoints(env)[api];
  if (api === "search-console") return "https://www.googleapis.com/webmasters/v3";
  if (api === "url-inspection") return "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect";
  return `https://googleads.googleapis.com/${env.GOOGLE_ADS_VERSION || GOOGLE_ADS_VERSION}`;
}

async function googleAccess(env: Env): Promise<string> {
  const refresh = env.GOOGLE_REFRESH_TOKEN!;
  if (googleToken && googleToken.refresh === refresh && googleToken.expires - TOKEN_MARGIN_MS > Date.now()) return googleToken.value;
  const answer = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID!, client_secret: env.GOOGLE_CLIENT_SECRET!, refresh_token: refresh, grant_type: "refresh_token" }).toString(),
  });
  const body = (await answer.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!answer.ok || !body.access_token) {
    throw new Error(`Google refused the gateway's refresh token (${body.error ?? answer.status}${body.error_description ? `: ${body.error_description}` : ""}); reconnect Google and update GOOGLE_REFRESH_TOKEN`);
  }
  googleToken = { refresh, value: body.access_token, expires: Date.now() + (body.expires_in ?? 3600) * 1000 };
  return googleToken.value;
}

/** What a workspace call sends: a mail becomes Gmail's `raw`, everything else goes as the target says. */
function workspaceBody(target: ReturnType<NonNullable<Operation["target"]>>): unknown {
  const mail = (target.body as { mail?: Task } | undefined)?.mail;
  if (!mail) return target.body;
  const list = (v: unknown) => (Array.isArray(v) ? (v as string[]) : []);
  const raw = rawMail({ to: list(mail.to), cc: list(mail.cc), subject: String(mail.subject), text: String(mail.text), inReplyTo: typeof mail.in_reply_to === "string" ? mail.in_reply_to : null });
  return { raw, ...(typeof mail.thread_id === "string" ? { threadId: mail.thread_id } : {}) };
}

async function send(op: Operation, task: Task, env: Env, workspaceToken: string | null = null): Promise<Response> {
  if (op.provider === "dataforseo") {
    return fetch(`${env.DATAFORSEO_BASE || DATAFORSEO_BASE}/${op.path}`, {
      method: op.method,
      headers: { authorization: `Basic ${btoa(`${env.DATAFORSEO_LOGIN}:${env.DATAFORSEO_PASSWORD}`)}`, "content-type": "application/json" },
      body: op.method === "POST" ? JSON.stringify([task]) : undefined,
    });
  }
  const target = op.target!(task);
  let access: string;
  try {
    access = workspaceToken ?? (await googleAccess(env));
  } catch (error) {
    throw new NotSent(error instanceof Error ? error.message : String(error));
  }
  const method = target.method ?? op.method;
  const body = workspaceToken === null ? target.body : workspaceBody(target);
  const answer = await fetch(`${googleBase(target.api, env)}${target.path}`, {
    method,
    headers: { authorization: `Bearer ${access}`, "content-type": "application/json", ...target.headers },
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
  if (answer.status === 401 && workspaceToken === null) googleToken = null;
  return answer;
}

function refused(error: Extract<CallOutcome, { kind: "refused" }>["error"], message: string, problems: readonly string[] = []): Ran {
  return { outcome: { kind: "refused", error, message, problems }, raw: null };
}

/** Decide and run one call. Exactly one `Ledger.begin` per invocation; the upstream is called only on `execute`.
 *
 * The settle and the `gateway.call` row go to `ctx.waitUntil`, off the caller's path: the reservation already counts at
 * its estimate in every grant and daily total (`Ledger.SPENT` includes `reserved`), so a caller that calls again before
 * the settle lands cannot overspend, and a settle that never lands turns `unsettled` after 15 minutes. */
export async function runCall(
  env: Env,
  ctx: ExecutionContext,
  approveOrigin: string,
  operation: string,
  task: Task,
  onBehalf: OnBehalf,
  caller: RpcCaller | "http",
  redeem: string | null,
): Promise<Ran> {
  const op = OPERATIONS.get(operation);
  if (!op) return refused("unknown_operation", `No operation ${operation}; the menu lists them.`);
  const problems = validate(op, task);
  if (problems.length) return refused("invalid_params", `${operation} does not take this task.`, problems);
  const { label, secrets } = PROVIDERS[op.provider];
  if (secrets.some((secret) => !env[secret])) return refused("not_configured", `The gateway has no ${label} credentials; set ${secrets.join(", ")}.`);
  const workspaceBot = (onBehalf.account ?? FOUNDER) === FOUNDER ? legacyIdentity(onBehalf.machine).bot : onBehalf.machine as BotId;
  let workspaceToken: string | null = null;
  if (WORKSPACE.includes(op.provider)) {
    const lent = await vault(env, onBehalf.account ?? FOUNDER).googleAccess(onBehalf.account ?? FOUNDER, workspaceBot, op.provider as WorkspaceProduct);
    if ("error" in lent) return refused("not_connected", lent.error);
    workspaceToken = lent.token;
  }
  const price = op.price(task);
  const detail = describe(op, task);
  const book = ledger(env, onBehalf.account);
  // A bot's token is signed, not stored in the ledger: the bound Worker checked it on this request, and the machine it
  // names must be a live bot of the account. A legacy machine's token is always checked by the ledger itself.
  const vouched = caller !== "http" && onBehalf.account !== undefined && (await vault(env, onBehalf.account).epochs())[onBehalf.machine] !== undefined;
  const decision = await book.begin({
    token: onBehalf.machine,
    credential: onBehalf.credential,
    runToken: onBehalf.runToken,
    session: onBehalf.session,
    redeem,
    bound: caller !== "http",
    vouched,
    operation,
    requestHash: await sha256(`${operation}\n${canonical(task)}`),
    usd: price,
    detail,
  });
  if (decision.kind === "unauthorized") return refused("unauthorized", "The bot token this call came with is revoked; nothing ran.");
  if (decision.kind === "mismatch") return refused("ticket_mismatch", `This call cannot redeem ticket ${redeem}: ${decision.reason}.`);
  if (decision.kind === "denied") {
    const message = `The user denied this exact request (ticket ${decision.ticket}${decision.by ? `, by ${decision.by}` : ""}). Do not retry it; work without it or ask the user.`;
    return { outcome: { kind: "denied", ticket: decision.ticket, operation, message }, raw: null };
  }
  if (decision.kind === "approval") {
    const approveUrl = `${approveOrigin}/approve/${decision.ticket}`;
    if (decision.asked) {
      const notice = { kind: "ticket", ticket: decision.ticket, machine: onBehalf.machine, session: onBehalf.session, operation, priceUsd: price, detail: `${label} ${detail}`, approveUrl } as const;
      ctx.waitUntil(announce(env, notice, onBehalf.account));
    }
    const message = heldMessage(price, approveUrl, decision.grant, decision.ceiling, approveOrigin, caller !== "http");
    return { outcome: { kind: "held", ticket: decision.ticket, operation, priceUsd: price, approveUrl, grant: view(decision.grant), message }, raw: null };
  }
  const call = {
    account: onBehalf.account,
    machine: onBehalf.machine,
    session: onBehalf.session,
    agent: onBehalf.agent,
    operation,
    provider: op.provider,
    via: decision.via,
    estimateUsd: price,
    started: Date.now(),
    ...(caller === "http" ? {} : { relayedBy: caller }),
  };
  let upstream: Response;
  let text: string;
  try {
    upstream = await send(op, task, env, workspaceToken);
    text = await upstream.text();
    if (upstream.status === 401 && workspaceToken !== null) ctx.waitUntil(vault(env, onBehalf.account ?? FOUNDER).googleRefused(onBehalf.account ?? FOUNDER, workspaceBot));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof NotSent) {
      ctx.waitUntil(book.settle(decision.charge, null, false));
      recordCall(env, ctx, { ...call, chargedUsd: null, ok: false, status: null });
      return refused("upstream_unreachable", `${label} did not answer: ${reason}`);
    }
    // Workers answer an unreachable origin with a 52x response, so a throw here means the request went out.
    ctx.waitUntil(book.settleUncertain(decision.charge));
    recordCall(env, ctx, { ...call, chargedUsd: null, ok: null, status: null });
    const message = `${label} may have run this call (${reason}). It counts at its ${usd(price)} estimate and is not sent again; check whether it ran before asking for it again.`;
    return { outcome: { kind: "uncertain", charge: decision.charge, operation, estimateUsd: price, message }, raw: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const fields = (parsed && typeof parsed === "object" ? parsed : {}) as { status_code?: number; cost?: number };
  const chargedUsd = op.provider === "dataforseo" && typeof fields.cost === "number" ? fields.cost : null;
  const ok = upstream.ok && (op.provider !== "dataforseo" || fields.status_code === DATAFORSEO_OK);
  ctx.waitUntil(book.settle(decision.charge, chargedUsd, ok));
  recordCall(env, ctx, { ...call, chargedUsd, ok, status: upstream.status });
  console.log(
    JSON.stringify({
      "event.name": "gateway.execute_tool",
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": `${op.provider}.${operation}`,
      "gateway.token": onBehalf.machine,
      "gateway.via": decision.via,
      "gateway.grant": decision.grant ?? null,
      "gateway.estimate_usd": price,
      "gateway.charged_usd": chargedUsd,
      "gateway.ok": ok,
      "http.response.status_code": upstream.status,
    }),
  );
  return {
    outcome: { kind: "done", ok, status: upstream.status, body: parsed === undefined ? text : parsed, charge: decision.charge, via: decision.via, estimateUsd: price, chargedUsd },
    raw: { text, contentType: upstream.headers.get("content-type") ?? "application/json" },
  };
}

const REFUSED_STATUS = { unknown_operation: 404, invalid_params: 400, not_configured: 503, not_connected: 403, upstream_unreachable: 502, ticket_mismatch: 409 } as const;

/** The HTTP answer for a `Ran`, byte for byte the route's answer before RPC existed, so gateway.py keeps working. */
export function httpAnswer(operation: string, ran: Ran): Response {
  const outcome = ran.outcome;
  switch (outcome.kind) {
    case "done":
      return new Response(ran.raw!.text, {
        status: outcome.status,
        headers: {
          "content-type": ran.raw!.contentType,
          "x-gateway-charge": outcome.charge,
          "x-gateway-via": outcome.via,
          "x-gateway-estimate-usd": String(outcome.estimateUsd),
          ...(outcome.chargedUsd === null ? {} : { "x-gateway-charged-usd": String(outcome.chargedUsd) }),
        },
      });
    case "held": {
      const grant = outcome.grant && { id: outcome.grant.id, status: outcome.grant.status, cap_usd: outcome.grant.capUsd, spent_usd: outcome.grant.spentUsd };
      const body = { error: "approval_required", ticket: outcome.ticket, operation, price_usd: outcome.priceUsd, approve_url: outcome.approveUrl, grant, message: outcome.message };
      return json(body, 402);
    }
    case "denied":
      return json({ error: "denied", ticket: outcome.ticket, operation, message: outcome.message }, 403);
    case "uncertain":
      // Not 502: gateway.py retries 429 and 5xx, and this call must not be sent again.
      return json({ error: "upstream_uncertain", charge: outcome.charge, operation, estimate_usd: outcome.estimateUsd, message: outcome.message }, 424);
    case "refused": {
      if (outcome.error === "unauthorized") return unauthorized();
      const body = outcome.error === "invalid_params" ? { error: outcome.error, operation, problems: outcome.problems } : { error: outcome.error, message: outcome.message };
      return json(body, REFUSED_STATUS[outcome.error]);
    }
  }
}
