import type { GatewayContract } from "../../gateway/src/contract";
import type { TelemetryContract } from "../../telemetry/src/contract";
import type { Desk } from "./desk";

export interface Env {
  DESK: DurableObjectNamespace<Desk>;
  /** The gateway's `GatewayRpc`: box bot tokens are checked there, and `/usage` reads spending there. */
  GATEWAY: GatewayContract;
  /** Telemetry's `TelemetryRpc`: `/usage` reads model usage and call counts there. */
  TELEMETRY: TelemetryContract;
  /** The Telegram Bot API token of the owner's bot. */
  TELEGRAM_API_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  /** The Bot API's base URL; unset in production. A local run points it at a fake Bot API. */
  TELEGRAM_API?: string;
  /** The owner's numeric Telegram user id, which is also the id of their private chat with the bot, where every
   * project's topic lives. Messages from anyone else are dropped silently. */
  OWNER_TELEGRAM_ID?: string;
  /** A Fly.io token that may reach the Sprites' private URLs: ringing a doorbell is one authenticated request. */
  SPRITES_TOKEN?: string;
  /** The owner's Sprites organization, as in `https://http--<sprite>--default--<SPRITES_ORG>.sprites.app`, the only
   * host a doorbell rings. Unset, no box is accepted. */
  SPRITES_ORG?: string;
  TIMEZONE?: string;
  /** The client's origin (`https://app.<domain>`). Unset, every client route answers 503. */
  APP_ORIGIN?: string;
  /** The RP ID of the client's passkeys; unset, APP_ORIGIN's host. On the owner's domain, the domain itself. */
  RP_ID?: string;
  /** The owner's attachments, under `att/<bot>/<uuid>/<name>`; a lifecycle rule deletes them after 30 days. */
  FILES?: R2Bucket;
  /** The app server's VAPID key pair for Web Push (see webpush.ts); without both, nothing is pushed. */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  /** The PWA's built files (web/dist). */
  ASSETS?: Fetcher;
}
