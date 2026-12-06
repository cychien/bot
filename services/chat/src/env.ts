import type { GatewayContract } from "../../gateway/src/contract";
import type { Desk } from "./desk";
import type { BoxSpec } from "./model";

export interface Env {
  DESK: DurableObjectNamespace<Desk>;
  /** The gateway's `GatewayRpc`: box machine tokens are checked there, and `/usage` reads there. */
  GATEWAY: GatewayContract;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  /** The owner's numeric Telegram user id. Messages from anyone else are dropped silently. */
  OWNER_TELEGRAM_ID?: string;
  /** JSON `BoxSpec[]`: every box with its lane and slots, for example a Sprite on "main" with 6 slots and a Sprite on
   * "cron" with 2. */
  BOXES?: string;
  /** A Fly.io token that may reach the Sprites' private URLs: ringing a doorbell is one authenticated request. */
  SPRITES_TOKEN?: string;
  DEFAULT_WORKSPACE?: string;
  TIMEZONE?: string;
}

/** The configured boxes, parsed once per isolate; a malformed `BOXES` is a deploy error, answered 503 everywhere. */
export function boxes(env: Env): BoxSpec[] {
  // JSON.parse(env.BOXES ?? "[]"); each { name: /^[a-z0-9-]{1,32}$/, machine: token name, doorbell: https URL | null,
  //   lane: /^[a-z0-9-]{1,32}$/, slots: 1..8 }; every lane a thread or schedule names must have a box
  throw new Error("not implemented");
}
