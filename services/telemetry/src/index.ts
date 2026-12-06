// telemetry: the one writer of D1 `events`. It takes Claude Code's native OpenTelemetry and the telemetry skill's hook
// events over OTLP, and the gateway's `gateway.call` rows over RPC, and answers usage queries. It decides nothing.
//
//   POST /otlp/v1/logs    Authorization: Bearer <bot token>  ->  one `events` row per log record
//
// The gateway keeps its own `/otlp/v1/logs` as a forwarder (`TelemetryRpc.ingestLogs`) while machines move to this one.
import type { Env } from "./env";
import { ingest } from "./ingest";
import { json } from "./util";

export { TelemetryRpc } from "./rpc";

async function ingestLogs(request: Request, env: Env): Promise<Response> {
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const machine = bearer ? await env.GATEWAY.machineToken(bearer) : null;
  if (!machine) return json({ error: "unauthorized", message: "Send a bot token the gateway issued: Authorization: Bearer <token>." }, 401);
  return ingest(request, env.EVENTS, machine);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/otlp/v1/logs" && request.method === "POST") return ingestLogs(request, env);
    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;
