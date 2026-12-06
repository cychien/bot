import type { CallRecord } from "./contract";
import { CALL_EVENT, MAX_TEXT } from "./util";

/** The `gateway.call` row for one call. A call sent whose answer was lost (`ok` null) counts at its estimate, as the
 * ledger settles it; a failed call at what the provider charged, else nothing. */
export async function insertCall(db: D1Database, call: CallRecord): Promise<void> {
  const now = Date.now();
  const cost = call.chargedUsd ?? (call.ok === false ? 0 : call.estimateUsd);
  const attrs = {
    provider: call.provider,
    via: call.via,
    estimate_usd: call.estimateUsd,
    status: call.status,
    ...(call.subject ? { subject: call.subject.slice(0, MAX_TEXT) } : {}),
    ...(call.relayedBy ? { relayed_by: call.relayedBy } : {}),
  };
  await db
    .prepare(
      "INSERT INTO events (ts, received, machine, source, event, session, agent, tool, cost_usd, duration_ms, success, attrs) " +
        "VALUES (?, ?, ?, 'gateway', ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      call.started,
      now,
      call.machine,
      CALL_EVENT,
      call.session?.slice(0, MAX_TEXT) ?? null,
      call.agent?.slice(0, MAX_TEXT) ?? null,
      call.operation,
      cost,
      Math.max(now - call.started, 0),
      call.ok === null ? null : call.ok ? 1 : 0,
      JSON.stringify(attrs),
    )
    .run();
}
