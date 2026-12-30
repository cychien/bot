import type { TelemetryContract } from "../../telemetry/src/contract";
import type { GatewayContract } from "../../gateway/src/contract";
import type { Companion } from "./companion";
import type { Desk } from "./desk";
import type { Screen } from "./screen";
import type { Terminal } from "./terminal";

export interface Env {
  CONTEXT_AI?: Ai;
  READ_LOADER?: WorkerLoader;
  DESK: DurableObjectNamespace<Desk>;
  /** One per terminal ticket: pairs a device with a box's PTY (terminal.ts). */
  TERMINALS: DurableObjectNamespace<Terminal>;
  /** One per screen ticket: pairs a device with a box's screen (screen.ts). */
  SCREENS: DurableObjectNamespace<Screen>;
  /** One per companion ticket: pairs a bot's box with its owner's computer (companion.ts). */
  COMPANIONS: DurableObjectNamespace<Companion>;
  /** The gateway's `GatewayRpc`: bot tokens, client sign-in, bots' Sprites, and card decisions. */
  GATEWAY: GatewayContract;
  TELEMETRY?: Pick<TelemetryContract, "recordLatency">;
  /** The owner's Sprites organization, as in `https://http--<sprite>--default--<SPRITES_ORG>.sprites.app`, the only
   * host a doorbell rings. Unset, no box is accepted. */
  SPRITES_ORG?: string;
  /** The zone the Desk writes times in, as in a usage limit's end. */
  TIMEZONE?: string;
  /** The client's origin (`https://app.<domain>`). Unset, every client route answers 503. */
  APP_ORIGIN?: string;
  /** The gateway's public origin, where services reach a bot's own addresses. Unset, no bot gets one. */
  GATEWAY_ORIGIN?: string;
  /** A bot's own mail address, with `*` where its own part goes (`*@in.example.com`), on a domain whose mail Email Routing
   * hands to the gateway. Unset, no bot gets one. */
  MAIL_ADDRESS?: string;
  /** The RP ID of the client's passkeys; unset, APP_ORIGIN's host. On the owner's domain, the domain itself. */
  RP_ID?: string;
  /** Other origins a Google sign-in may come back to, comma-separated, any port as `:*` (`http://127.0.0.1:*`): a dev
   * proxy in front of the client. Unset, only APP_ORIGIN. */
  SIGNIN_RETURN_ORIGINS?: string;
  /** Attachments, under `att/<bot>/<uuid>/<name>` for the founder and `files/<account>/<bot>/...` for any other account; lifecycle rules on both prefixes delete them after 30 days. */
  FILES?: R2Bucket;
  /** The app server's VAPID key pair for Web Push (see webpush.ts); without both, nothing is pushed. */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  /** The key for Apple's push service, for Bucky's own apps on Apple devices (see apns.ts): the text of the .p8 file, its
   * key ID, and the team's ID. Without all three, those apps get no notices. */
  APNS_KEY?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  /** The PWA's built files (web/dist). */
  ASSETS?: Fetcher;
}
