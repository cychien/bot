import type { TelemetryContract } from "../../telemetry/src/contract";
import type { NoticeSink } from "./contract";
import type { Ledger } from "./ledger";

export interface Env {
  LEDGER: DurableObjectNamespace<Ledger>;
  /** telemetry's `TelemetryRpc`: the one writer of `events`, sent every call's row and the forwarded OTLP logs. */
  TELEMETRY: TelemetryContract;
  /** chat's `ChatRpc`: in phase 2, every approval notice goes there instead of ntfy. */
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
  NTFY_TOPIC?: string;
  /** An ntfy access token, so ntfy.sh rate-limits the owner's account instead of the IP Workers share with everyone. */
  NTFY_TOKEN?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ADMIN_EMAILS?: string;
  TIMEZONE?: string;
  DATAFORSEO_BASE?: string;
  NTFY_BASE?: string;
  /** A new value forgets every passkey on the next /admin visit (`wrangler deploy --var PASSKEY_RESET:<date>`). */
  PASSKEY_RESET?: string;
}
