import { WorkerEntrypoint } from "cloudflare:workers";

const rows = [];
let unavailable = false;
export class TelemetryRpc extends WorkerEntrypoint {
  async failNext() {
    unavailable = true;
  }

  async recordLatency(record) {
    if (unavailable) {
      unavailable = false;
      throw new Error("telemetry unavailable");
    }
    rows.push(record);
  }

  async drain() {
    return rows.splice(0);
  }
}
export default { fetch: () => new Response(null, { status: 404 }) };
