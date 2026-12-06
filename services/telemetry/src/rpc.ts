// What a bound Worker may ask of telemetry: the gateway records its calls and forwards OTLP, chat reads usage for
// `/usage`. Only the account's owner can deploy a binding to this entrypoint.
import { WorkerEntrypoint } from "cloudflare:workers";
import { insertCall } from "./calls";
import type { CallRecord, TelemetryContract, UsageRange, UsageSummary } from "./contract";
import type { Env } from "./env";
import { ingest } from "./ingest";
import { usage } from "./usage";

export class TelemetryRpc extends WorkerEntrypoint<Env> implements TelemetryContract {
  async recordCall(call: CallRecord): Promise<void> {
    try {
      await insertCall(this.env.EVENTS, call);
    } catch (error) {
      console.log(JSON.stringify({ "event.name": "telemetry.record_failed", operation: call.operation, error: String(error) }));
    }
  }

  async usage(range: UsageRange): Promise<UsageSummary> {
    return usage(this.env.EVENTS, range);
  }

  async ingestLogs(request: Request, machine: string): Promise<Response> {
    return ingest(request, this.env.EVENTS, machine);
  }
}
