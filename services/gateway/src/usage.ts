// Reading usage back. The numbers were always recorded (D1 `events`, the ledger's charges); nothing read them but a
// hand-typed `wrangler d1 execute`. This is the one reader, so the chat's `/usage` and any later dashboard agree.
import type { UsageRange, UsageSummary } from "./contract";
import type { Env } from "./env";

/** Model usage from Claude Code's native OTel rows only (`event = 'claude_code.api_request'`, typed columns), never
 * from the telemetry hook's `session.*` attrs: those are running totals per session, and summing them double counts.
 * Third-party calls from `gateway.call` rows; spend from the ledger, which knows reservations the rows do not. */
export async function usage(env: Env, range: UsageRange): Promise<UsageSummary> {
  // model: SELECT COUNT(*), COUNT(DISTINCT session), SUM(cost_usd), SUM(input_tokens), SUM(output_tokens)
  //        FROM events WHERE event = 'claude_code.api_request' AND ts >= ? AND ts < ? [AND session = ?]
  // calls: SELECT tool, COUNT(*), SUM(cost_usd), SUM(success = 0) FROM events
  //        WHERE event = 'gateway.call' AND ts >= ? AND ts < ? [AND session = ?] GROUP BY tool
  // spent + grants: ledger(env).spentBetween(since, until), ledger(env).openGrants()
  throw new Error("not implemented");
}
