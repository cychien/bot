import type { GatewayContract } from "../../gateway/src/contract";
import type { ToolSession } from "./session";

export interface Env {
  /** One ToolSession per (machine, Claude Code session): its executions, pauses, stored results, and grant. */
  SESSIONS: DurableObjectNamespace<ToolSession>;
  /** Worker Loader: a fresh isolate per execution pass, no network, no bindings but the connectors' RPC. */
  LOADER: WorkerLoader;
  /** The gateway's `GatewayRpc`: the menu, every third-party call, decisions, grants, and box token checks. */
  GATEWAY: GatewayContract;
}
