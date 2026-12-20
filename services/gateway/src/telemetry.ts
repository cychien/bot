// The gateway's side of telemetry, which owns D1 `events`: every call's `gateway.call` row goes there over the
// TELEMETRY binding, and the gateway's `/otlp/v1/logs` forwards there until every machine sends to telemetry itself.
import { FOUNDER, legacyIdentity, type Identity } from "./identity";
import type { CallRecord } from "../../telemetry/src/contract";
import type { Env } from "./env";
import { json } from "./util";

export type { CallRecord };

/** Off the caller's path: a row telemetry fails to take is logged and never fails the call. */
export function recordCall(env: Env, ctx: ExecutionContext, call: CallRecord): void {
  ctx.waitUntil(deliver(env, call));
}

async function deliver(env: Env, call: CallRecord): Promise<void> {
  try {
    const account = call.account ?? FOUNDER;
    const bot = call.bot ?? (account === FOUNDER ? legacyIdentity(call.machine).bot : call.machine);
    await env.TELEMETRY.recordCall({ ...call, account, bot });
  } catch (error) {
    console.log(JSON.stringify({ "event.name": "gateway.telemetry_failed", operation: call.operation, error: String(error) }));
  }
}

/** The same body and content type, under the machine the gateway named from its token; the token itself stays here. */
export async function forwardLogs(request: Request, env: Env, who: Identity): Promise<Response> {
  const forwarded = new Request(request.url, {
    method: "POST",
    headers: { "content-type": request.headers.get("content-type") ?? "" },
    body: request.body,
  });
  try {
    return await env.TELEMETRY.ingestLogs(forwarded, who.legacyMachine ?? who.bot, who);
  } catch (error) {
    console.log(JSON.stringify({ "event.name": "gateway.telemetry_failed", operation: "otlp", error: String(error) }));
    return json({ error: "telemetry_unavailable", message: "Telemetry did not take the logs; send them again later." }, 502);
  }
}
