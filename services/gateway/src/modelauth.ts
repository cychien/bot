// Model sign-ins as every Worker speaks of them. A login is the user's own model account: a claude.ai or ChatGPT sign-in,
// or an API key. Its secret lives sealed in the account's Vault and is used only by modelproxy.ts; a machine gets
// scoped routing credentials in `MachineAuth`.

export const MODEL_PROVIDERS = ["anthropic", "openai"] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];
export type ModelLoginKind = "subscription" | "api-key";
export type ModelLoginState = "ok" | "expired";

export interface ModelLoginView {
  id: string;
  provider: ModelProvider;
  kind: ModelLoginKind;
  label: string;
  state: ModelLoginState;
  createdAt: number;
}

export interface ModelSettings {
  logins: ModelLoginView[];
  /** The login each provider runs on for every bot without its own pick. */
  defaults: Partial<Record<ModelProvider, string>>;
  /** Bots with their own pick, by provider. */
  bots: Record<string, Partial<Record<ModelProvider, string>>>;
}

export type ModelSecret =
  | { provider: "anthropic"; kind: "api-key"; key: string }
  | { provider: "anthropic"; kind: "subscription"; token: string }
  | { provider: "openai"; kind: "api-key"; key: string }
  | { provider: "openai"; kind: "subscription"; accessToken: string; refreshToken: string; accountId: string; expiresAt: number };

/** A secret on its way to an upstream, tagged with the login it came from. */
export type ModelCredential = ModelSecret & { login: string };

export type SignInStep = { start: true } | { finish: string };
export type SignInAnswer = ModelLoginView | { pending: { code: string; url: string; poll: string; interval: number } } | { waiting: true } | { error: string };

export interface MachineLogins {
  anthropic?: ModelLoginKind;
  openai?: { kind: "api-key" } | { kind: "subscription"; accountId: string; planType: string | null };
}

export type RuntimeScope = "anthropic" | "openai" | "git" | "tools" | "logs" | "preview" | "keys";
export type RuntimeLeases = Record<RuntimeScope, string> & { expiresAt: number };

export interface MachineAuth {
  leases?: RuntimeLeases;
  claude: { env: Record<string, string> } | null;
  codex: { env: Record<string, string>; config: Record<string, string>; chatgpt: { accessToken: string; accountId: string; planType: string | null } | null } | null;
  git: Record<string, string>;
}

export const CHATGPT_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const OPENAI_AUTH = "https://auth.openai.com";
export const CHATGPT_DEVICE_URL = `${OPENAI_AUTH}/codex/device`;
/** A ChatGPT access token is refreshed this long before it expires, so a request never carries one that lapses mid-turn. */
export const REFRESH_AHEAD_MS = 5 * 60_000;
/** How long a lent credential may be cached in a Worker isolate. */
export const LEND_MS = 60_000;

const ANTHROPIC_KEY = /^sk-ant-api\d\d-[A-Za-z0-9_-]{20,}$/;
const CLAUDE_TOKEN = /^sk-ant-oat\d\d-[A-Za-z0-9_-]{20,}$/;
const OPENAI_KEY = /^sk-[A-Za-z0-9_-]{20,}$/;

/** The secret a pasted key or token is, or why it is not one. A claude.ai sign-in is the token `claude setup-token`
 * prints; a ChatGPT sign-in comes from the device-code flow, never pasted. */
export function parsePasted(provider: ModelProvider, value: string): Exclude<ModelSecret, { accessToken: string }> | { error: string } {
  const text = value.trim();
  if (provider === "anthropic") {
    if (ANTHROPIC_KEY.test(text)) return { provider, kind: "api-key", key: text };
    if (CLAUDE_TOKEN.test(text)) return { provider, kind: "subscription", token: text };
    return { error: "That is not an Anthropic API key (sk-ant-api…) or a token from `claude setup-token` (sk-ant-oat…)." };
  }
  if (OPENAI_KEY.test(text) && !text.startsWith("sk-ant-")) return { provider, kind: "api-key", key: text };
  return { error: "That is not an OpenAI API key (sk-…). Sign in with ChatGPT instead to use a ChatGPT plan." };
}

export function labelOf(secret: ModelSecret, email?: string): string {
  if (secret.kind === "subscription") return secret.provider === "anthropic" ? "Claude subscription" : `ChatGPT${email ? ` (${email})` : ""}`;
  return `${secret.provider === "anthropic" ? "Anthropic" : "OpenAI"} API key …${secret.key.slice(-4)}`;
}

/** The claims of a JWT, unverified: only for fields of a token the gateway itself just got from the issuer over TLS. */
export function jwtClaims(token: string): Record<string, unknown> {
  const part = token.split(".")[1] ?? "";
  try {
    return JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export interface ChatgptTokens {
  accessToken: string;
  refreshToken: string;
  accountId: string;
  expiresAt: number;
  email?: string;
}

/** ChatGPT's token answer as the Vault stores it; null when it lacks what a request needs. */
export function chatgptTokens(answer: Record<string, unknown>, previous?: { refreshToken: string; accountId: string }): ChatgptTokens | null {
  const accessToken = typeof answer.access_token === "string" ? answer.access_token : "";
  const refreshToken = typeof answer.refresh_token === "string" ? answer.refresh_token : previous?.refreshToken ?? "";
  if (!accessToken || !refreshToken) return null;
  const idClaims = typeof answer.id_token === "string" ? jwtClaims(answer.id_token) : {};
  const auth = (idClaims["https://api.openai.com/auth"] ?? jwtClaims(accessToken)["https://api.openai.com/auth"] ?? {}) as Record<string, unknown>;
  const accountId = typeof auth.chatgpt_account_id === "string" ? auth.chatgpt_account_id : previous?.accountId ?? "";
  const exp = jwtClaims(accessToken).exp;
  if (!accountId || typeof exp !== "number") return null;
  return { accessToken, refreshToken, accountId, expiresAt: exp * 1000, email: typeof idClaims.email === "string" ? idClaims.email : undefined };
}

/** The bot id that names an account-wide default. */
export const DEFAULT_BOT = "*";
