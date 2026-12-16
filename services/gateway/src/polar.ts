// Polar, the merchant of record: checkout and the customer portal for Plus, the subscription webhooks that set an
// account's plan, and the hourly awake minutes its meter bills past the included hours. Polar never blocks overage,
// so the Ledger's permits are what keep an account within its cap.
import type { Env } from "./env";
import { setPlan } from "./directory";
import { type AccountId, accountId } from "./identity";

const POLAR_API = "https://api.polar.sh";
const SIGNATURE_TOLERANCE_S = 5 * 60;

export function polarConfigured(env: Env): boolean {
  return Boolean(env.POLAR_TOKEN && env.POLAR_PLUS_PRODUCT);
}

async function polar<T>(env: Env, path: string, body: unknown): Promise<T> {
  const response = await fetch(`${env.POLAR_API ?? POLAR_API}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.POLAR_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Polar answered ${response.status} to ${path}: ${(await response.text()).slice(0, 200)}`);
  return (await response.json()) as T;
}

/** A checkout for Plus, whose customer is the account itself, so every webhook and meter event names it. */
export async function checkoutUrl(env: Env, account: AccountId, email: string, returnUrl: string): Promise<string> {
  const made = await polar<{ url: string }>(env, "/v1/checkouts/", {
    products: [env.POLAR_PLUS_PRODUCT],
    external_customer_id: account,
    ...(email ? { customer_email: email } : {}),
    success_url: returnUrl,
    return_url: returnUrl,
  });
  return made.url;
}

/** Polar's own page for the account's subscription: its card, invoices, and cancelling. */
export async function portalUrl(env: Env, account: AccountId, returnUrl: string): Promise<string> {
  const made = await polar<{ customer_portal_url: string }>(env, "/v1/customer-sessions/", { external_customer_id: account, return_url: returnUrl });
  return made.customer_portal_url;
}

/** One meter event per account per closed hour; `external_id` makes a resend the same event. */
export interface AwakeEvent {
  account: AccountId;
  hour: number;
  minutes: number;
}

export async function ingestAwake(env: Env, events: readonly AwakeEvent[]): Promise<void> {
  if (!events.length) return;
  await polar(env, "/v1/events/ingest", {
    events: events.map((e) => ({
      name: "bot.awake",
      external_customer_id: e.account,
      external_id: `${e.account}:${e.hour}`,
      timestamp: new Date((e.hour + 1) * 3_600_000 - 1000).toISOString(),
      metadata: { minutes: e.minutes },
    })),
  });
}

const bytes = (text: string) => new TextEncoder().encode(text);

function base64(data: ArrayBuffer): string {
  let text = "";
  for (const b of new Uint8Array(data)) text += String.fromCharCode(b);
  return btoa(text);
}

/** Standard Webhooks, as Polar signs with a secret made since September 2026: HMAC-SHA256 under the base64 key after
 * `whsec_`, over `<id>.<timestamp>.<body>`, in a space-separated list of `v1,<signature>`. */
export async function verifiedWebhook(secret: string, headers: Headers, body: string, nowMs: number): Promise<boolean> {
  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const signatures = headers.get("webhook-signature");
  if (!id || !timestamp || !signatures || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE_S) return false;
  let key: Uint8Array;
  try {
    key = Uint8Array.from(atob(secret.replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
  } catch {
    return false;
  }
  const hmac = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = base64(await crypto.subtle.sign("HMAC", hmac, bytes(`${id}.${timestamp}.${body}`)));
  return signatures.split(" ").some((s) => {
    const [version, signature] = s.split(",", 2);
    return version === "v1" && signature !== undefined && timingSafeEqual(signature, expected);
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Statuses in which a subscription still gives Plus: a cancelled one stays active to its period's end, and a failed
 * payment is retried while past due. */
const PLUS_STATUSES = new Set(["active", "trialing", "past_due"]);

export interface PlanVerdict {
  account: AccountId;
  plan: "free" | "plus";
  period: { start: number; end: number } | null;
  customer: string | null;
  at: number;
}

/** What a subscription webhook says the account's plan now is; null for any other event, or one naming no account. */
export function planVerdict(env: Env, event: unknown): PlanVerdict | null {
  const e = event as { type?: unknown; timestamp?: unknown; data?: Record<string, unknown> };
  if (typeof e?.type !== "string" || !e.type.startsWith("subscription.") || !e.data) return null;
  const d = e.data;
  const customer = d.customer as { id?: unknown; external_id?: unknown } | undefined;
  if (typeof customer?.external_id !== "string") return null;
  let account: AccountId;
  try {
    account = accountId(customer.external_id);
  } catch {
    return null;
  }
  const plus = d.product_id === env.POLAR_PLUS_PRODUCT && PLUS_STATUSES.has(String(d.status));
  const start = Date.parse(String(d.current_meter_period_start ?? d.current_period_start ?? ""));
  const end = Date.parse(String(d.current_meter_period_end ?? d.current_period_end ?? ""));
  const at = Date.parse(String(d.modified_at ?? e.timestamp ?? ""));
  return {
    account,
    plan: plus ? "plus" : "free",
    period: plus && Number.isFinite(start) && Number.isFinite(end) && end > start ? { start, end } : null,
    customer: typeof customer.id === "string" ? customer.id : null,
    at: Number.isFinite(at) ? at : Date.parse(String(e.timestamp)) || 0,
  };
}

/** `POST /hooks/polar`: a signed subscription event sets the account's plan. Anything else is acknowledged and
 * dropped, so Polar does not retry it. */
export async function polarWebhook(env: Env, request: Request): Promise<Response> {
  const body = await request.text();
  if (!env.POLAR_WEBHOOK_SECRET || !(await verifiedWebhook(env.POLAR_WEBHOOK_SECRET, request.headers, body, Date.now()))) {
    return new Response(null, { status: 401 });
  }
  let event: unknown;
  try {
    event = JSON.parse(body);
  } catch {
    return new Response(null, { status: 400 });
  }
  const verdict = planVerdict(env, event);
  if (!verdict) return new Response(null, { status: 202 });
  const applied = await setPlan(env, verdict.account, verdict);
  console.log(JSON.stringify({ event: "gateway.plan_set", account: verdict.account, plan: verdict.plan, applied, type: (event as { type: string }).type }));
  return new Response(null, { status: 202 });
}
