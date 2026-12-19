export const API_PROVIDERS = {
  meta: {
    name: "Meta Ads",
    host: "graph.facebook.com",
    credential: "Access token with ads_read",
    operations: {
      accounts: "List ad accounts",
      campaigns: "List campaigns for account (numeric ID)",
      insights: "Read spend, impressions and clicks for account (numeric ID), days (7 or 30)",
    },
  },
  stripe: {
    name: "Stripe",
    host: "api.stripe.com",
    credential: "Restricted key with Balance read access",
    operations: { balance: "Read available and pending balances" },
  },
} as const;

export type ApiProvider = keyof typeof API_PROVIDERS;
export type Recipe = { provider: ApiProvider; operations: string[] };
export type Proposal = Recipe & { reason: string };
export type ConnectorEdit = { op: "connect"; recipe: Recipe; secret: string } | { op: "toggle"; enabled: boolean } | { op: "remove" };
export type Outcome = { ok: true; text: string } | { error: string };

export function validRecipe(r: Recipe): boolean {
  if (!r || typeof r.provider !== "string" || !Object.hasOwn(API_PROVIDERS, r.provider) || !Array.isArray(r.operations)) return false;
  const allowed = API_PROVIDERS[r.provider].operations;
  return !!r.operations.length && new Set(r.operations).size === r.operations.length && r.operations.every((op) => typeof op === "string" && Object.hasOwn(allowed, op));
}

export const ID = /^[a-z][a-z0-9-]{0,39}$/;
export const builtIn = (id: string) => ["github", "slack", "google"].includes(id);

export function proposal(args: Record<string, unknown>): Proposal | null {
  if (Object.keys(args).some((k) => !["id", "provider", "operations", "reason"].includes(k))) return null;
  const { id, provider, operations, reason } = args;
  if (typeof id !== "string" || !ID.test(id) || builtIn(id) || typeof reason !== "string" || !reason.trim() || reason.length > 300) return null;
  const r = { provider, operations } as Recipe;
  return validRecipe(r) ? { ...r, reason: reason.trim() } : null;
}
