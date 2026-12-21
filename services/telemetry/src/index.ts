// telemetry: the one writer of D1 `events`. It takes Claude Code's native OpenTelemetry and the telemetry skill's hook
// events over OTLP, and the gateway's `gateway.call` rows over RPC, and answers usage queries. It decides nothing.
//
//   POST /otlp/v1/logs    Authorization: Bearer <bot token>  ->  one `events` row per log record
//
// The gateway keeps its own `/otlp/v1/logs` as a forwarder (`TelemetryRpc.ingestLogs`) while machines move to this one.
import { resolveBot } from "../../gateway/src/principal";
import { botEvents } from "./query";
import type { Env } from "./env";
import { ingest } from "./ingest";
import { json } from "./util";

export { TelemetryRpc } from "./rpc";

async function authenticated(request: Request, env: Env): Promise<Response> {
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const who = !bearer ? null : bearer.startsWith("bks1.") && request.method === "POST"
    ? await env.GATEWAY.runtimeIdentity(bearer, "logs")
    : await resolveBot(env.GATEWAY, bearer);
  if (!who) return json({ error: "unauthorized", message: "Send a bot token the gateway issued: Authorization: Bearer <token>." }, 401);
  return request.method === "GET" ? botEvents(request, env.EVENTS, who) : ingest(request, env.EVENTS, who);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/otlp/v1/logs" && request.method === "POST") return authenticated(request, env);
    if (path === "/v1/events" && request.method === "GET") return authenticated(request, env);
    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;
