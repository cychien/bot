// Polar, the merchant of record: checkouts for Plus and for add-on hours, the customer portal, and the signed webhooks
// that say what was paid for. Until its credentials are set nothing is offered.
import type { Env } from "./env";
import { type AccountId, accountId } from "./identity";
import type { AccountPlan } from "./directory";
import { type Offers, PACK_SECONDS, type Span, periodAt } from "./meter";

const POLAR_API = "https://api.polar.sh";
const POLAR_VERSION = "2026-10";
const TIMEOUT_MS = 10_000;
const SIGNATURE_TOLERANCE_S = 5 * 60;

export type Product = "plus" | "hours";

/** The product to sell, if it can be: without the webhook secret a payment would never arrive. */
function productOf(env: Env, what: Product): string | null {
  if (!env.POLAR_TOKEN || !env.POLAR_WEBHOOK_SECRET) return null;
  return (what === "plus" ? env.POLAR_PLUS_PRODUCT : env.POLAR_PACK_PRODUCT) || null;
}

export function sells(env: Env, what: Product): boolean {
  return productOf(env, what) !== null;
}

/** What the account can do at Polar now. Nobody pays for anything during the beta. */
export function offersTo(env: Env, account: AccountPlan | null, now: number): Offers {
  if (!account) return { plus: false, hours: false, manage: false };
  const { plan } = periodAt(account, now);
  return {
    plus: plan === "free" && !account.paymentDue && sells(env, "plus"),
    hours: plan === "plus" && !account.beta && sells(env, "hours"),
    manage: account.customer !== null && account.plan !== "founder" && sells(env, "plus"),
  };
}

async function polar<T>(env: Env, path: string, body: unknown): Promise<T> {
  const response = await fetch(`${env.POLAR_API || POLAR_API}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.POLAR_TOKEN}`, "content-type": "application/json", "polar-version": POLAR_VERSION },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Polar answered ${response.status} to ${path}: ${(await response.text()).slice(0, 200)}`);
  return (await response.json()) as T;
}

/** A checkout whose customer is the account itself, so every webhook names it. Paid, it comes back to `returnUrl` with
 * what was bought and the checkout's id, which Polar writes over the braces. */
export async function checkoutUrl(env: Env, what: Product, account: AccountId, email: string, returnUrl: string): Promise<string> {
  const paid = new URL(returnUrl);
  paid.searchParams.set("bought", what);
  const made = await polar<{ url: string }>(env, "/v1/checkouts/", {
    products: [productOf(env, what)],
    external_customer_id: account,
    ...(email ? { customer_email: email } : {}),
    success_url: `${paid}&checkout={CHECKOUT_ID}`,
    return_url: returnUrl,
  });
  return made.url;
}

/** Polar's own page for the account: its card, its invoices, and cancelling. */
export async function portalUrl(env: Env, account: AccountId, returnUrl: string): Promise<string> {
  const made = await polar<{ customer_portal_url: string }>(env, "/v1/customer-sessions/", { external_customer_id: account, return_url: returnUrl });
  return made.customer_portal_url;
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

interface PolarEvent {
  type: string;
  at: number;
  account: AccountId;
  customer: string | null;
  data: Record<string, unknown>;
}

const time = (value: unknown): number | null => {
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : null;
};

/** A webhook about one of our accounts, dated by its object's last change, since deliveries come in any order. */
function polarEvent(body: unknown): PolarEvent | null {
  const e = body as { type?: unknown; timestamp?: unknown; data?: Record<string, unknown> } | null;
  if (typeof e?.type !== "string" || !e.data || typeof e.data !== "object") return null;
  const customer = e.data.customer as { id?: unknown; external_id?: unknown } | undefined;
  const at = time(e.data.modified_at) ?? time(e.data.created_at) ?? time(e.timestamp);
  if (typeof customer?.external_id !== "string" || typeof e.data.id !== "string" || at === null) return null;
  try {
    return { type: e.type, at, account: accountId(customer.external_id), customer: typeof customer.id === "string" ? customer.id : null, data: e.data };
  } catch {
    return null;
  }
}

/** `past_due`: a renewal's payment failed, and Polar tries it again for three weeks. */
export type SubscriptionStanding = "active" | "past_due" | "ended";

const STANDING: Readonly<Record<string, SubscriptionStanding>> = { active: "active", trialing: "active", past_due: "past_due" };

export interface Subscription {
  id: string;
  account: AccountId;
  state: SubscriptionStanding;
  period: Span | null;
  /** When it stops, once cancelled for the end of its period. */
  endsAt: number | null;
  customer: string | null;
  at: number;
}

/** What a webhook says a subscription to Plus now is; null for any other event. */
export function subscriptionOf(env: Env, body: unknown): Subscription | null {
  const event = polarEvent(body);
  if (!event?.type.startsWith("subscription.")) return null;
  const { data: d, account, customer, at } = event;
  const start = time(d.current_period_start);
  const end = time(d.current_period_end);
  return {
    id: d.id as string, account, customer, at,
    state: (d.product_id === env.POLAR_PLUS_PRODUCT && STANDING[String(d.status)]) || "ended",
    period: start !== null && end !== null && end > start ? { start, end } : null,
    endsAt: d.cancel_at_period_end === true ? (time(d.ends_at) ?? end) : null,
  };
}

/** An order's statuses in the order it goes through them. */
const ORDER_STATUSES = ["draft", "pending", "void", "paid", "partially_refunded", "refunded"];

export interface PackOrder {
  id: string;
  account: AccountId;
  checkout: string | null;
  /** How far along ORDER_STATUSES it is, which settles two states of the same moment. */
  step: number;
  /** The add-on time it pays for now: a whole pack, less the share refunded, and none until it is paid. */
  seconds: number;
  at: number;
}

/** What a webhook says an order of add-on hours now is; null for any other event. */
export function packOrderOf(env: Env, body: unknown): PackOrder | null {
  const event = polarEvent(body);
  if (!event?.type.startsWith("order.") || !env.POLAR_PACK_PRODUCT || event.data.product_id !== env.POLAR_PACK_PRODUCT) return null;
  const { data: d, account, at } = event;
  const step = ORDER_STATUSES.indexOf(String(d.status));
  if (step < 0) return null;
  const net = Number(d.net_amount) || 0;
  const kept = d.status === "paid" ? 1 : d.status === "partially_refunded" && net > 0 ? Math.max(0, 1 - Number(d.refunded_amount) / net) : 0;
  return { id: d.id as string, account, checkout: typeof d.checkout_id === "string" ? d.checkout_id : null, step, seconds: Math.round(PACK_SECONDS * kept), at };
}
