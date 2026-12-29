import { ASK_FIRST } from "./connector";
import type { CallOutcome, GrantView, OnBehalf, RpcCaller } from "./contract";
import type { Env } from "./env";
import { type GrantStatus, ledger } from "./ledger";
import { announce } from "./notices";
import { OPERATIONS, type Target, type Task, validate } from "./operations";
import { googleEndpoints, PRODUCT_NAMES, rawMail } from "./connectors/google";
import type { AccountId, BotId } from "./identity";
import { boundCaller } from "./tokens";
import { vault } from "./vault";
import { recordCall } from "./telemetry";
import { canonical, sha256, usd } from "./util";

/** Where approve links point: the gateway's own origin (`GATEWAY_ORIGIN`), the one host the passkeys' RP ID covers, even
 * for a caller that reached the gateway at another host (its workers.dev name); else, unconfigured, the host it reached.
 * RPC calls have no Request, so they need GATEWAY_ORIGIN. */
export function origin(env: Env, request: Request | null): string {
  if (env.GATEWAY_ORIGIN) return env.GATEWAY_ORIGIN;
  if (request) return new URL(request.url).origin;
  throw new Error("not_configured: set GATEWAY_ORIGIN to the gateway's own origin");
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

/** What a workspace call sends: a mail becomes Gmail's `raw`, everything else goes as the target says. */
function workspaceBody(target: Target): unknown {
  const mail = (target.body as { mail?: Task } | undefined)?.mail;
  if (!mail) return target.body;
  const list = (v: unknown) => (Array.isArray(v) ? (v as string[]) : []);
  const raw = rawMail({ to: list(mail.to), cc: list(mail.cc), subject: String(mail.subject), text: String(mail.text), inReplyTo: typeof mail.in_reply_to === "string" ? mail.in_reply_to : null });
  return { raw, ...(typeof mail.thread_id === "string" ? { threadId: mail.thread_id } : {}) };
}

function refused(error: Extract<CallOutcome, { kind: "refused" }>["error"], message: string, problems: readonly string[] = []): CallOutcome {
  return { kind: "refused", error, message, problems };
}

/** Null when chat cannot say. */
export async function mustAsk(env: Env, account: AccountId, bot: BotId, session: string | null): Promise<boolean | null> {
  try {
    return (await env.NOTICES?.mustAsk?.(account, bot, session)) ?? false;
  } catch {
    return null;
  }
}

export async function runCall(
  env: Env,
  ctx: ExecutionContext,
  approveOrigin: string,
  operation: string,
  task: Task,
  onBehalf: OnBehalf,
  caller: RpcCaller,
  redeem: string | null,
): Promise<CallOutcome> {
  const op = OPERATIONS.get(operation);
  if (!op) return refused("unknown_operation", `No operation ${operation}; the menu lists them.`);
  const problems = validate(op, task);
  if (problems.length) return refused("invalid_params", `${operation} does not take this task.`, problems);
  const principal = await boundCaller(env, onBehalf);
  if (!principal) return refused("unauthorized", "The bot token this call came with is revoked; nothing ran.");
  const { account, bot } = principal.who;
  if (op.acts) {
    const asks = await mustAsk(env, account, bot, onBehalf.session);
    if (asks === null) return refused("upstream_unreachable", "Bucky could not check who set this run off, so nothing was sent. Try again in a minute.");
    if (asks) return refused("needs_owner", ASK_FIRST);
  }
  const store = vault(env, account);
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return refused("not_configured", "Google Workspace is not configured.");
  const lent = await store.googleAccess(account, bot, op.provider);
  if ("error" in lent) return refused("not_connected", lent.error);
  const target = op.target(task);
  const method = target.method ?? op.method;
  return runMeteredCall(env, ctx, approveOrigin, onBehalf, caller, redeem, {
    operation,
    task,
    bot,
    vouched: principal.epoch !== null,
    provider: op.provider,
    price: op.price(task),
    label: PRODUCT_NAMES[op.provider],
    detail: operation,
    async send() {
      const response = await fetch(googleEndpoints(env)[op.provider] + target.path, {
        method,
        redirect: "manual",
        headers: { authorization: `Bearer ${lent.token}`, "content-type": "application/json" },
        body: method === "POST" ? JSON.stringify(workspaceBody(target)) : undefined,
      });
      if (response.status === 401) ctx.waitUntil(store.googleRefused(account, bot));
      const text = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      return { body, status: response.status, ok: response.ok, chargedUsd: null };
    },
  });
}

interface MeteredCall {
  operation: string;
  task: Task;
  bot?: BotId;
  vouched: boolean;
  provider: string;
  price: number;
  label: string;
  detail: string;
  send(): Promise<{ status: number; ok: boolean; body: unknown; chargedUsd: number | null }>;
}

export async function runMeteredCall(
  env: Env,
  ctx: ExecutionContext,
  approveOrigin: string,
  onBehalf: OnBehalf,
  caller: RpcCaller | "http",
  redeem: string | null,
  plan: MeteredCall,
): Promise<CallOutcome> {
  const { operation, task, provider, price, detail, label, vouched } = plan;
  const book = ledger(env, onBehalf.account);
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
    return { kind: "denied", ticket: decision.ticket, operation, message };
  }
  if (decision.kind === "approval") {
    const approveUrl = `${approveOrigin}/approve/${decision.ticket}`;
    if (decision.asked) {
      const notice = { kind: "ticket", ticket: decision.ticket, machine: onBehalf.machine, session: onBehalf.session, operation, priceUsd: price, detail: `${label} ${detail}`, approveUrl } as const;
      ctx.waitUntil(announce(env, notice, onBehalf.account));
    }
    const message = heldMessage(price, approveUrl, decision.grant, decision.ceiling, approveOrigin, caller !== "http");
    return { kind: "held", ticket: decision.ticket, operation, priceUsd: price, approveUrl, grant: view(decision.grant), message };
  }
  const call = {
    account: onBehalf.account,
    machine: onBehalf.machine,
    session: onBehalf.session,
    agent: onBehalf.agent,
    operation,
    provider,
    bot: plan.bot,
    via: decision.via,
    estimateUsd: price,
    started: Date.now(),
    ...(caller === "http" ? {} : { relayedBy: caller }),
  };
  let result: Awaited<ReturnType<MeteredCall["send"]>>;
  try {
    result = await plan.send();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // Workers answer an unreachable origin with a 52x response, so a throw here means the request went out.
    ctx.waitUntil(book.settleUncertain(decision.charge));
    recordCall(env, ctx, { ...call, chargedUsd: null, ok: null, status: null });
    const message = `${label} may have run this call (${reason}). It counts at its ${usd(price)} estimate and is not sent again; check whether it ran before asking for it again.`;
    return { kind: "uncertain", charge: decision.charge, operation, estimateUsd: price, message };
  }
  const { status, chargedUsd, ok } = result;
  ctx.waitUntil(book.settle(decision.charge, chargedUsd, ok));
  recordCall(env, ctx, { ...call, chargedUsd, ok, status });
  console.log(
    JSON.stringify({
      "event.name": "gateway.execute_tool",
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": `${provider}.${operation}`,
      "gateway.token": onBehalf.machine,
      "gateway.via": decision.via,
      "gateway.grant": decision.grant ?? null,
      "gateway.estimate_usd": price,
      "gateway.charged_usd": chargedUsd,
      "gateway.ok": ok,
      "http.response.status_code": status,
    }),
  );
  return { kind: "done", ...result, charge: decision.charge, via: decision.via, estimateUsd: price };
}
