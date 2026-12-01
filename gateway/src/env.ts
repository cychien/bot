import type { Ledger } from "./ledger";

export interface Env {
  LEDGER: DurableObjectNamespace<Ledger>;
  TELEMETRY: D1Database;
  DATAFORSEO_LOGIN?: string;
  DATAFORSEO_PASSWORD?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REFRESH_TOKEN?: string;
  GOOGLE_ADS_VERSION?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  NTFY_TOPIC?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ADMIN_EMAILS?: string;
  TIMEZONE?: string;
  DATAFORSEO_BASE?: string;
  NTFY_BASE?: string;
}
