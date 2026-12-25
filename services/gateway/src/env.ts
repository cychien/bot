import type { MachineSink } from "./machine";
import type { MachinePool } from "./machinepool";
import type { Vault } from "./vault";
import type { TelemetryContract } from "../../telemetry/src/contract";
import type { NoticeSink } from "./contract";
import type { Ledger } from "./ledger";
import type { ConnectionSink, EventSink } from "./connector";

export interface Env {
  CUSTOM_CONNECTOR_EGRESS?: "public" | "development";
  CONNECTOR_DEV_PORT?: string;
  CONNECTOR_DEV_TOKEN?: string;
  /** A Cloudflare API token that can deploy Workers, and its account: `/land-setup` stores them as a repository's deploy secrets. */
  CLOUDFLARE_DEPLOY_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  VAULT: DurableObjectNamespace<Vault>;
  POOL: DurableObjectNamespace<MachinePool>;
  DIRECTORY: D1Database;
  RUNTIME: R2Bucket;
  RUNTIME_PUBLIC_KEY?: string;
  TOKEN_KEYS?: string;
  /** AES-256 key, base64url, sealing every secret the Vault keeps. */
  KEK?: string;
  /** Bucky's egress relay on Fly, which carries ChatGPT sign-in traffic chatgpt.com refuses from Workers egress. */
  EGRESS_RELAY_URL?: string;
  EGRESS_RELAY_SECRET?: string;
  LEDGER: DurableObjectNamespace<Ledger>;
  /** telemetry's `TelemetryRpc`: the one writer of `events`, sent every call's row and the forwarded OTLP logs. */
  TELEMETRY: TelemetryContract;
  /** chat's `ChatRpc`: every approval notice goes there, as a card in the asking bot's chat. */
  NOTICES?: NoticeSink & Partial<MachineSink> & Partial<EventSink & ConnectionSink>;
  /** The gateway's own origin, for approve links built without a Request (RPC calls). Its hostname is the passkeys' rpID. */
  GATEWAY_ORIGIN?: string;
  SLACK_CALLBACK_ORIGIN?: string;
  /** The chat client's origin, which an invite link opens. */
  APP_ORIGIN?: string;
  /** Cloudflare Email Sending, and the address its mail comes from, on a domain onboarded there. */
  EMAIL: SendEmail;
  EMAIL_FROM: string;
  /** Slack's Web API base; slack.com's unless the workspace lives elsewhere (GovSlack) or a test fakes Slack. */
  SLACK_API?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  LAND_GITHUB_APP_ID?: string;
  LAND_GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  /** GitHub's API base; unset in production. A local run points it at a fake. */
  GITHUB_API?: string;
  /** github.com, unset in production; a local run points it at a fake. */
  GITHUB_WEB?: string;
  /** The App's slug (its install page) and its OAuth client, which proves who installed it. */
  GITHUB_APP_SLUG?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** The repository whose global AGENTS.md and skills the client's library edits, as owner/name, and its branch. */
  LIBRARY_REPO?: string;
  LIBRARY_BRANCH?: string;
  /** The land relay's URL, told to a bot with its setup token, so the repository it sets up joins its Sprite's runner. */
  LAND_RELAY_URL?: string;
  /** The Sprites organization whose preview URLs a `ready` preview/boot report may link (`reportBoot`). */
  SPRITES_ORG?: string;
  /** A token of the whole Sprites organization: only it may set a Sprite's URL settings (`urlAuthRoute`). */
  SPRITES_TOKEN?: string;
  /** The Sprites API's base URL; unset in production. A local run points it at a fake. */
  SPRITES_API?: string;
  /** The checkpoint of the template Sprite a new bot forks from, as `services/sprites/template.py build` prints it. */
  BOT_TEMPLATE?: string;
  /** Enable only after the template includes the session-aware managed launcher. */
  MACHINE_SESSIONS?: string;
  /** The template Sprite itself; unset, `bot-template`. The dev stack's is `bot-template-dev`, in the same organization. */
  BOT_TEMPLATE_SPRITE?: string;
  /** The owner's git name and email: a bot's commits are the owner's, and the bot only lands them. */
  OWNER_GIT_NAME?: string;
  OWNER_GIT_EMAIL?: string;
  /** Only for a template checkpoint older than the gateway's model proxy, whose kept `remote.py bot` still asks for it;
   * delete it once BOT_TEMPLATE names a checkpoint built after. */
  CLAUDE_CODE_OAUTH_TOKEN?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ADMIN_EMAILS?: string;
  /** Polar: an organization token (checkouts and customer sessions), the Plus subscription and the 60-hour add-on it
   * sells, the secret its webhooks are signed with, and its API's base URL, unset in production. Without the token,
   * the secret and a product, that product is not offered. */
  POLAR_TOKEN?: string;
  POLAR_PLUS_PRODUCT?: string;
  POLAR_PACK_PRODUCT?: string;
  POLAR_WEBHOOK_SECRET?: string;
  POLAR_API?: string;
  /** HMAC key for the sign-in state Google carries back. */
  STATE_KEY?: string;
  /** Google sign-in's own OAuth client, apart from the Google connector's. */
  GOOGLE_SIGNIN_CLIENT_ID?: string;
  GOOGLE_SIGNIN_CLIENT_SECRET?: string;
  /** Google's sign-in endpoints; unset in production. A local run points it at a fake. */
  GOOGLE_SIGNIN_API?: string;
  /** Every Google endpoint the connector calls, under one local stand-in; unset in production. */
  GOOGLE_CONNECT_API?: string;
  /** The Pub/Sub topic Gmail watches publish to, `projects/<project>/topics/<topic>`. */
  GOOGLE_PUSH_TOPIC?: string;
  /** The push subscription's OIDC audience and service account, which /hooks/google checks. */
  GOOGLE_PUSH_AUDIENCE?: string;
  GOOGLE_PUSH_ACCOUNT?: string;
  TIMEZONE?: string;
  /** The RP ID of the gateway's own passkey pages; unset, the page's host. On the owner's domain it is the domain itself,
   * so the client at app.<domain> and these pages share one passkey. */
  RP_ID?: string;
  /** What autonomous runs may spend a day in all, without the owner's review, when /admin sets no daily limit. */
  RUN_DAILY_BUDGET_USD?: string;
  /** A new value forgets every passkey on the next /admin visit (`wrangler deploy --var PASSKEY_RESET:<date>`). */
  PASSKEY_RESET?: string;
}
