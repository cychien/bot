// What a bound Worker may ask of telemetry: the gateway records its calls and forwards OTLP, chat reads usage for
// `/usage`. Only the account's owner can deploy a binding to this entrypoint.
import { FOUNDER, legacyIdentity, type Identity } from "../../gateway/src/identity";
import type { Scope, EventQuery, LatencyRecord } from "./contract";
import { events, messages } from "./query";
import { WorkerEntrypoint } from "cloudflare:workers";
import { insertCall } from "./calls";
import type { CallRecord, TelemetryContract, UsageRange, UsageSummary } from "./contract";
import type { Env } from "./env";
import { ingest } from "./ingest";
import { usage } from "./usage";

export class TelemetryRpc extends WorkerEntrypoint<Env> implements TelemetryContract {
  async recordLatency(record: LatencyRecord): Promise<void> {
    await this.env.EVENTS.prepare(
      "INSERT INTO events (ts, received, account, bot, machine, source, event, model, duration_ms, success, attrs) VALUES (?, ?, ?, ?, ?, 'desk', ?, ?, ?, ?, ?)",
    ).bind(record.ts, Date.now(), record.account, record.bot, record.machine, record.event, record.model, record.durationMs, record.success ? 1 : 0, JSON.stringify(record.attrs)).run();
  }

  async recordCall(call: CallRecord): Promise<void> {
    try {
      await insertCall(this.env.EVENTS, call);
    } catch (error) {
      console.log(JSON.stringify({ "event.name": "telemetry.record_failed", operation: call.operation, error: String(error) }));
    }
  }

  async usage(range: UsageRange, scope: Scope = { account: FOUNDER, bot: null }): Promise<UsageSummary> {
    return usage(this.env.EVENTS, scope, range);
  }

  async events(scope: Scope, query: EventQuery) {
    return events(this.env.EVENTS, scope, query);
  }

  async messages(scope: Scope, range: { since: number; until: number }) {
    return messages(this.env.EVENTS, scope, range);
  }

  async ingestLogs(request: Request, machine: string, who: Identity = legacyIdentity(machine)): Promise<Response> {
    return ingest(request, this.env.EVENTS, who);
  }
}
