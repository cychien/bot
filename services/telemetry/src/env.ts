import type { GatewayContract } from "../../gateway/src/contract";

export interface Env {
  /** D1 `skills-telemetry`, table `events`: every OTel record and every `gateway.call` row. Telemetry is its one writer. */
  EVENTS: D1Database;
  /** The gateway's `GatewayRpc`: an OTLP sender's bot token is checked there. */
  GATEWAY: GatewayContract;
}
