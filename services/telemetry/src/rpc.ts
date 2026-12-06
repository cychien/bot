// What a bound Worker may ask of telemetry: the gateway records its calls, chat reads usage for `/usage`. Only the
// account's owner can deploy a binding to this entrypoint.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { CallRecord, TelemetryContract, UsageRange, UsageSummary } from "./contract";
import type { Env } from "./env";

export class TelemetryRpc extends WorkerEntrypoint<Env> implements TelemetryContract {
  async recordCall(call: CallRecord): Promise<void> {
    // moved from the gateway's telemetry.ts: INSERT INTO events (..., 'gateway', 'gateway.call', ...), success = ok
    // === null ? null : ok ? 1 : 0, relayedBy in attrs; catch -> log { "event.name": "telemetry.record_failed" }
    throw new Error("not implemented");
  }

  async usage(range: UsageRange): Promise<UsageSummary> {
    // model: SELECT COUNT(*), COUNT(DISTINCT session), SUM(cost_usd), SUM(input_tokens), SUM(output_tokens)
    //        FROM events WHERE event = 'claude_code.api_request' AND ts >= ? AND ts < ? [AND session = ?]
    //        (never the telemetry hook's `session.*` attrs: they are running totals, and summing them double counts)
    // calls: SELECT tool, COUNT(*), SUM(cost_usd), SUM(success = 0), SUM(success IS NULL) FROM events
    //        WHERE event = 'gateway.call' AND ts >= ? AND ts < ? [AND session = ?] GROUP BY tool
    throw new Error("not implemented");
  }
}
