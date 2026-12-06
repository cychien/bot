// Telemetry's TelemetryRpc as chat sees it: a fixed day of usage.
import { WorkerEntrypoint } from "cloudflare:workers";

export class TelemetryRpc extends WorkerEntrypoint {
  async usage() {
    return {
      model: { apiEquivalentUsd: 1.234, inputTokens: 12345, outputTokens: 4567, requests: 45, sessions: 3 },
      calls: { total: 12, failed: 1, uncertain: 0, byOperation: [{ operation: "dataforseo.keywords", calls: 8, costUsd: 0.4 }] },
    };
  }

  async recordCall() {}
}

export default { fetch: () => new Response(null, { status: 404 }) };
