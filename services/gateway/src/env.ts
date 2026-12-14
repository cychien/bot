import type { TelemetryContract } from "../../telemetry/src/contract";
import type { NoticeSink } from "./contract";
import type { Ledger } from "./ledger";

export interface Env {
  LEDGER: DurableObjectNamespace<Ledger>;
  /** telemetry's `TelemetryRpc`: the one writer of `events`, sent every call's row and the forwarded OTLP logs. */
  TELEMETRY: TelemetryContract;
  /** chat's `ChatRpc`: in phase 2, every approval notice goes there instead of the owner's Telegram chat. */
  NOTICES?: NoticeSink;
  /** The gateway's own origin, for approve links built without a Request (RPC calls). Its hostname is the passkeys' rpID. */
  GATEWAY_ORIGIN?: string;
  DATAFORSEO_LOGIN?: string;
  DATAFORSEO_PASSWORD?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REFRESH_TOKEN?: string;
  GOOGLE_ADS_VERSION?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  /** The Sprites organization whose preview URLs a `ready` preview/boot report may link (`reportBoot`). */
  SPRITES_ORG?: string;
  /** A token of the whole Sprites organization: only it may set a Sprite's URL settings (`urlAuthRoute`). */
  SPRITES_TOKEN?: string;
  /** The Sprites API's base URL; unset in production. A local run points it at a fake. */
  SPRITES_API?: string;
  /** The checkpoint of `bot-template` a new bot forks from, as `services/sprites/template.py build` prints it. */
  BOT_TEMPLATE?: string;
  /** The Claude Code token every bot's Sprite gets, so rotating it needs no new template. */
  CLAUDE_CODE_OAUTH_TOKEN?: string;
  /** The owner's bot and Telegram user id: phase 1 sends each approval request there. */
  TELEGRAM_API_TOKEN?: string;
  OWNER_TELEGRAM_ID?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ADMIN_EMAILS?: string;
  TIMEZONE?: string;
  DATAFORSEO_BASE?: string;
  TELEGRAM_API_BASE?: string;
  /** The RP ID of the gateway's own passkey pages; unset, the page's host. On the owner's domain it is the domain itself,
   * so the client at app.<domain> and these pages share one passkey. */
  RP_ID?: string;
  /** A new value forgets every passkey on the next /admin visit (`wrangler deploy --var PASSKEY_RESET:<date>`). */
  PASSKEY_RESET?: string;
}
