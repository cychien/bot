import { allBindings, bindings, validAccess, validVars, type ApiAccess, type Credential, type ProgramKeys } from "./credentials.js";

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
export type Route = {
  method: "GET" | "POST";
  path: string;
  inputs: Record<string, "string" | "number" | "boolean">;
  rows?: string;
  fields: string[];
};
export type Definition = { host: string; auth: "bearer" | "x-api-key"; routes: Record<string, Route> };
export type Recipe = { operations: string[] } & (
  | { provider: ApiProvider; definition?: never }
  | { provider: "api"; definition: ApiAccess }
  | { provider: "env"; definition: ProgramKeys }
  | { provider: "custom"; definition: Definition }
);
export type Proposal = Recipe & { reason: string };
export type ConnectorEdit = { op: "connect"; recipe: Recipe; secret: Credential; previous?: Recipe } | { op: "toggle"; enabled: boolean } | { op: "remove" };
export type Outcome = { ok: true; text: string } | { error: string };
export type Lent = { env: Record<string, string> } | { error: string };

export const ID = /^[a-z][a-z0-9-]{0,39}$/;
export const BUILT_INS = { slack: "Slack", github: "GitHub", google: "Google" } as const;
export const builtIn = (id: string): id is keyof typeof BUILT_INS => Object.hasOwn(BUILT_INS, id);

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const only = (v: object, keys: string[]) => Object.keys(v).every((k) => keys.includes(k));
const field = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(s) && !/^(constructor|prototype|access_token|token|password|authorization|api[_-]?key|secret|cookie)$/i.test(s);

function validHost(host: unknown): boolean {
  if (typeof host !== "string" || host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) return false;
  return !/(^|\.)(localhost|internal|home|local|arpa|lan|invalid|onion|fly\.io|sprites\.app|hirebucky\.com)$/.test(host) && !host.split(".").some((s) => s.startsWith("xn--"));
}

function validRoute(r: Route): boolean {
  return object(r) && only(r, ["method", "path", "inputs", "rows", "fields"]) &&
    (r.method === "GET" || r.method === "POST") &&
    typeof r.path === "string" && r.path.length <= 200 && /^(?:\/[a-zA-Z0-9_-][a-zA-Z0-9._~-]*)+\/?$/.test(r.path) &&
    object(r.inputs) && Object.keys(r.inputs).length <= 12 && Object.entries(r.inputs).every(([k, v]) => field(k) && (v === "string" || v === "number" || v === "boolean")) &&
    (r.rows === undefined || (typeof r.rows === "string" && r.rows.split(".").length <= 4 && r.rows.split(".").every(field))) &&
    Array.isArray(r.fields) && r.fields.length > 0 && r.fields.length <= 24 && r.fields.every(field) && new Set(r.fields).size === r.fields.length;
}

export function readAllowed(recipe: Recipe, operation: string, input: Record<string, unknown>): boolean {
  if (!recipe.operations.includes(operation)) return false;
  switch (recipe.provider) {
    case "api": return operation === "request" && input.method === "GET" && !("body" in input);
    case "custom": return recipe.definition.routes[operation]?.method === "GET";
    case "meta": return ["accounts", "campaigns", "insights"].includes(operation);
    case "stripe": return operation === "balance";
    default: return false;
  }
}

export function validRecipe(r: Recipe): boolean {
  if (!object(r) || !only(r, ["provider", "operations", "definition"]) || typeof r.provider !== "string" || !Array.isArray(r.operations)) return false;
  if (!r.operations.length || r.operations.length > 8 || new Set(r.operations).size !== r.operations.length || !r.operations.every((s) => typeof s === "string" && ID.test(s))) return false;
  if (r.provider !== "custom" && r.provider !== "api" && r.provider !== "env") {
    if (!Object.hasOwn(API_PROVIDERS, r.provider) || r.definition !== undefined) return false;
    return r.operations.every((op) => Object.hasOwn(API_PROVIDERS[r.provider].operations, op));
  }
  if (r.provider === "env") return object(r.definition) && only(r.definition, ["vars"]) && validVars(r.definition) && r.operations.length === 1 && r.operations[0] === "run";
  const d = r.definition;
  if (!object(d) || !validHost(d.host) || typeof d.auth !== "string") return false;
  if (r.provider === "api") return only(d, ["host", "auth", "fields", "extra"]) && r.operations.length === 1 && r.operations[0] === "request" && validAccess(r.definition);
  if (d.auth !== "bearer" && d.auth !== "x-api-key") return false;
  const routes = r.definition.routes;
  return only(d, ["host", "auth", "routes"]) &&
    object(routes) && Object.keys(routes).length === r.operations.length && r.operations.every((op) => Object.hasOwn(routes, op) && validRoute(routes[op]!));
}

export function plainReason(reason: unknown): string | null {
  return typeof reason === "string" && reason.length <= 300 && !/https?:\/\/|[\u0000-\u001f]/i.test(reason) ? reason.trim() || null : null;
}

export function proposal(args: Record<string, unknown>): Proposal | null {
  const { id, reason: given, ...recipe } = args;
  const reason = plainReason(given);
  if (typeof id !== "string" || !ID.test(id) || builtIn(id) || !reason) return null;
  if (recipe.operations === undefined && recipe.provider === "api") recipe.operations = ["request"];
  if (recipe.operations === undefined && recipe.provider === "env") recipe.operations = ["run"];
  const r = recipe as Recipe;
  return validRecipe(r) && (r.provider !== "api" || !r.definition.extra) ? { ...r, reason } : null;
}

export type ApiProposal = Extract<Proposal, { provider: "api" }>;

export function extendAccess(active: ApiProposal, request: ApiProposal): ApiProposal | null {
  if (active.definition.host !== request.definition.host) return null;
  const current = allBindings(active.definition);
  const extra = [...active.definition.extra ?? []];
  for (const field of bindings(request.definition)) {
    const saved = current.find(f => f.key === field.key);
    if (saved && saved.header.toLowerCase() !== field.header.toLowerCase()) return null;
    if (!saved) extra.push({ ...field, reason: request.reason });
  }
  if (extra.length === (active.definition.extra?.length ?? 0)) return active;
  const definition = { ...active.definition, extra };
  return validAccess(definition) ? { ...active, definition } : null;
}

export function revokeAccess(active: ApiProposal, key: string): ApiProposal | null {
  const { extra, ...base } = active.definition;
  if (!extra?.some(f => f.key === key)) return null;
  const remaining = extra.filter(f => f.key !== key);
  return { ...active, definition: remaining.length ? { ...base, extra: remaining } : base };
}
