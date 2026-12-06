// One paid-or-free call, decided once, whatever asked: the HTTP route (`POST /v1/<provider>/<op>` from a skill script)
// and the RPC (`GatewayRpc.call` from the tools) both end here, so there is one place a call is validated, priced,
// put before the ledger, run, charged, and counted. `execute()` in index.ts becomes a thin adapter: parse the Request
// into (operation, task, onBehalf), call `runCall`, and map the outcome with `httpAnswer`.
import type { CallOutcome, OnBehalf, RpcCaller } from "./contract";
import type { Env } from "./env";
import type { Task } from "./operations";

/** The upstream answer exactly as it came, which the HTTP route returns verbatim. Null unless the call ran. */
export interface Raw {
  text: string;
  contentType: string;
}

export interface Ran {
  outcome: CallOutcome;
  raw: Raw | null;
}

/** Where approve links point. RPC calls have no Request to take an origin from, so the gateway names its own
 * (`GATEWAY_ORIGIN`); the passkeys' rpID is that hostname, so it is configuration, not a guess. */
export function origin(env: Env, request: Request | null): string {
  // return env.GATEWAY_ORIGIN ?? (request ? new URL(request.url).origin : throw not_configured)
  throw new Error("not implemented");
}

/** Decide and run one call. Exactly one `Ledger.begin` per invocation; the upstream is called only on `execute`.
 *
 * The settle and the `gateway.call` row go to `ctx.waitUntil`, off the caller's path: the reservation already counts at
 * its estimate in every grant and daily total (`Ledger.SPENT` includes `reserved`), so a caller that calls again before
 * the settle lands cannot overspend, and a settle that never lands turns `unsettled` after 15 minutes, as today. */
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
  // Moved, unchanged in meaning, from execute() in index.ts:
  //   op = OPERATIONS.get(operation)                         -> refused unknown_operation
  //   problems = validate(op, task)                           -> refused invalid_params (problems)
  //   PROVIDERS[op.provider].secrets missing                  -> refused not_configured
  //   price = op.price(task); detail = describe(op, task)
  //   decision = ledger(env).begin({ token: onBehalf.machine, runToken: onBehalf.runToken, session: onBehalf.session,
  //                                  redeem, bound: caller !== "http",
  //                                  operation, requestHash: sha256(`${operation}\n${canonical(task)}`), usd: price, detail })
  //   mismatch -> refused ticket_mismatch
  //   denied   -> { kind: "denied", ticket, operation, message }
  //   approval -> if created: ctx.waitUntil(announce(env, { kind: "ticket", ticket, machine, session, operation, priceUsd,
  //                                                         detail, approveUrl: `${approveOrigin}/approve/${ticket}` }))
  //               { kind: "held", ticket, operation, priceUsd: price, approveUrl, grant: view(decision.grant), message: heldMessage(...) }
  //   execute  -> started = Date.now()
  //               try upstream = await send(op, task, env)
  //               catch e:
  //                 e is a connect failure before any byte was sent (DNS, TLS, refused)
  //                   -> ctx.waitUntil(settle(charge, null, false) + recordCall(ok=false)); refused upstream_unreachable
  //                 otherwise (reset or timeout after sending: the provider may have run it)
  //                   -> ctx.waitUntil(settle(charge, price, null) + recordCall(ok=null)); uncertain { charge, estimateUsd: price }
  //               text = await upstream.text(); body = tryParse(text)
  //               chargedUsd = provider === "dataforseo" && typeof body.cost === "number" ? body.cost : null
  //               ok = upstream.ok && (provider !== "dataforseo" || body.status_code === 20000)
  //               ctx.waitUntil(ledger.settle(charge, chargedUsd, ok); recordCall(env, { machine, session, agent, operation,
  //                             provider, via, estimateUsd: price, chargedUsd, ok, status, started, relayedBy: caller }))
  //               { outcome: { kind: "done", ok, status, body: body ?? text, charge, via, estimateUsd: price, chargedUsd },
  //                 raw: { text, contentType } }
  throw new Error("not implemented");
}

/** The HTTP answer for a `Ran`, byte-compatible with today's route: the upstream body verbatim with the x-gateway
 * headers on `done`, 402 approval_required, 403 denied, 400/404/503/502 for refusals. gateway.py keeps working as is. */
export function httpAnswer(ran: Ran): Response {
  // done     -> new Response(raw.text, { status, headers: content-type, x-gateway-charge, x-gateway-via,
  //                                      x-gateway-estimate-usd, x-gateway-charged-usd? })
  // held     -> json({ error: "approval_required", ticket, operation, price_usd, approve_url, grant, message }, 402)
  // denied   -> json({ error: "denied", ticket, operation, message }, 403)
  // uncertain -> json({ error: "upstream_uncertain", charge, operation, estimate_usd, message }, 502)
  // refused  -> json({ error, message, problems? }, { unknown_operation: 404, invalid_params: 400, not_configured: 503,
  //                                                   upstream_unreachable: 502, ticket_mismatch: 409 }[error])
  throw new Error("not implemented");
}
