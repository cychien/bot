import type { UsageRange, UsageSummary } from "./contract";
import { CALL_EVENT } from "./util";

// Claude Code names the event in its `event.name` attribute ("api_request"), which ingestion prefers, and in the
// record's body ("claude_code.api_request"). Never the telemetry hook's `session.*` attrs: they are running totals.
const MODEL_EVENTS = "('api_request', 'claude_code.api_request')";
const IN_RANGE = "ts >= ?1 AND ts < ?2 AND (?3 IS NULL OR session = ?3)";

export async function usage(db: D1Database, range: UsageRange): Promise<UsageSummary> {
  const bounds = [range.since, range.until, range.session];
  const [model, calls] = await db.batch([
    db
      .prepare(
        `SELECT COUNT(*) AS requests, COUNT(DISTINCT session) AS sessions, COALESCE(SUM(cost_usd), 0) AS cost,
                COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(output_tokens), 0) AS output
         FROM events WHERE event IN ${MODEL_EVENTS} AND ${IN_RANGE}`,
      )
      .bind(...bounds),
    db
      .prepare(
        `SELECT tool AS operation, COUNT(*) AS calls, COALESCE(SUM(cost_usd), 0) AS cost,
                SUM(success = 0) AS failed, SUM(success IS NULL) AS uncertain
         FROM events WHERE event = '${CALL_EVENT}' AND source = 'gateway' AND ${IN_RANGE}
         GROUP BY tool ORDER BY cost DESC, calls DESC, operation`,
      )
      .bind(...bounds),
  ]);
  const m = (model.results as { requests: number; sessions: number; cost: number; input: number; output: number }[])[0];
  const rows = calls.results as { operation: string; calls: number; cost: number; failed: number; uncertain: number }[];
  return {
    model: { apiEquivalentUsd: m.cost, inputTokens: m.input, outputTokens: m.output, requests: m.requests, sessions: m.sessions },
    calls: {
      total: rows.reduce((sum, r) => sum + r.calls, 0),
      failed: rows.reduce((sum, r) => sum + r.failed, 0),
      uncertain: rows.reduce((sum, r) => sum + r.uncertain, 0),
      byOperation: rows.map((r) => ({ operation: r.operation, calls: r.calls, costUsd: r.cost })),
    },
  };
}
