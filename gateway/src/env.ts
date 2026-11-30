import type { Ledger } from "./ledger";

export interface Env {
  LEDGER: DurableObjectNamespace<Ledger>;
  DATAFORSEO_LOGIN?: string;
  DATAFORSEO_PASSWORD?: string;
  NTFY_TOPIC?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ADMIN_EMAILS?: string;
  TIMEZONE?: string;
  DATAFORSEO_BASE?: string;
  NTFY_BASE?: string;
}
