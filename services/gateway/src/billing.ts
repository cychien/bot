// What a payment changes: Polar's webhooks settle an account's subscription and add-on orders, and what waited for
// compute time goes on.
import { type AccountPlan, accountPlan, saveSubscription, setBeta } from "./directory";
import type { Env } from "./env";
import type { AccountId } from "./identity";
import { ledger } from "./ledger";
import { machinePool } from "./machinepool";
import type { PolarPage } from "./meter";
import { checkoutUrl, offersTo, packOrderOf, portalUrl, sells, subscriptionOf, verifiedWebhook } from "./polar";

const log = (event: string, fields: object) => console.log(JSON.stringify({ event, ...fields }));

/** `POST /hooks/polar`. A state is saved whole and only when newer, so an event delivered twice, late or out of order
 * changes nothing. A failure answers 500 and Polar sends the event again; events of no use here are taken and dropped. */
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
  try {
    await settle(env, event);
  } catch (error) {
    log("gateway.polar_webhook_failed", { type: (event as { type?: unknown }).type, message: String(error) });
    return new Response(null, { status: 500 });
  }
  return new Response(null, { status: 202 });
}

async function settle(env: Env, event: unknown): Promise<void> {
  const subscription = subscriptionOf(env, event);
  if (subscription) {
    const applied = await saveSubscription(env, subscription);
    log("gateway.subscription_settled", { account: subscription.account, state: subscription.state, applied });
    if (applied) await planChanged(env, subscription.account);
  }
  const order = packOrderOf(env, event);
  if (order && (await accountPlan(env, order.account))) {
    const applied = await ledger(env, order.account).settleOrder(order.account, order, Date.now());
    log("gateway.order_settled", { account: order.account, order: order.id, seconds: order.seconds, applied });
  }
}

async function planChanged(env: Env, account: AccountId): Promise<void> {
  const running = await ledger(env, account).planChanged(account, Date.now());
  await machinePool(env).setShare(account, running);
}

const AT_ONCE = 20;

/** Starts or ends the beta for everyone at once. An account that could not be told goes by it from its next permit, at
 * most one permit's time later. */
export async function switchBeta(env: Env, on: boolean): Promise<void> {
  const accounts = await setBeta(env, on);
  for (let i = 0; i < accounts.length; i += AT_ONCE) {
    await Promise.all(accounts.slice(i, i + AT_ONCE).map((account) =>
      planChanged(env, account).catch((error: unknown) => log("gateway.beta_not_told", { account, message: String(error) }))));
  }
  log("gateway.beta_switched", { on, accounts: accounts.length });
}

/** Where to go at Polar to buy Plus or add-on hours, or to manage what the account has there. */
export async function polarPage(env: Env, account: AccountId, what: PolarPage, returnUrl: string): Promise<{ url: string } | { error: string }> {
  const holder = await accountPlan(env, account);
  if (!holder || holder.plan === "founder") return { error: "This account is not billed." };
  if (!sells(env, "plus")) return { error: "Billing is not set up yet." };
  const offers = offersTo(env, holder, Date.now());
  try {
    if (what !== "manage" && offers[what]) return { url: await checkoutUrl(env, what, account, holder.email, returnUrl) };
    if (what === "hours") return { error: "This account cannot add hours right now." };
    return offers.manage ? { url: await portalUrl(env, account, returnUrl) } : { error: "This account has nothing to manage yet." };
  } catch (error) {
    log("gateway.polar_page_failed", { message: String(error) });
    return { error: "Polar did not answer. Try again in a minute." };
  }
}
