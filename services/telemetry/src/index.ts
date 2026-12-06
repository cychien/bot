// telemetry: the one writer of D1 `events`. It takes Claude Code's native OpenTelemetry and the telemetry skill's hook
// events over OTLP, and the gateway's `gateway.call` rows over RPC, and answers usage queries. It decides nothing.
//
//   POST /otlp/v1/logs    Authorization: Bearer <bot token>  ->  one `events` row per log record
//
// The gateway keeps its own `/otlp/v1/logs` as a forwarder while machines move to this one.
import type { Env } from "./env";

export { TelemetryRpc } from "./rpc";

/** OTLP logs as http/json from a machine, under its bot token: moved unchanged from the gateway's `ingestLogs` (size and
 * record limits, private text dropped, typed columns from known attributes, the rest in attrs). */
async function ingestLogs(request: Request, env: Env): Promise<Response> {
  // machine = await env.GATEWAY.machineToken(bearer) ?? 401
  // return ingest(await request.json(), env, machine)  -> { partialSuccess: {} }
  throw new Error("not implemented");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/otlp/v1/logs" && request.method === "POST") return ingestLogs(request, env);
    return Response.json({ error: "not_found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
