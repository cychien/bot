// Polar's side of billing: which webhooks are Polar's own, and what an event says a subscription or an order now is.
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { packOrderOf, sells, subscriptionOf, verifiedWebhook } from "../src/polar";

const SECRET = `whsec_${btoa("a-test-signing-key-of-32-bytes!!")}`;
const NOW = Date.UTC(2026, 11, 17, 9);
const ACCOUNT = "aaaaaaaaaaaaaaaa";
const env = { POLAR_TOKEN: "polar_oat_test", POLAR_WEBHOOK_SECRET: SECRET, POLAR_PLUS_PRODUCT: "prod_plus", POLAR_PACK_PRODUCT: "prod_pack" } as Env;

async function signed(body: string, id = "msg_1", at = NOW / 1000): Promise<Headers> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("a-test-signing-key-of-32-bytes!!"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${at}.${body}`)));
  return new Headers({ "webhook-id": id, "webhook-timestamp": String(at), "webhook-signature": `v1,${btoa(String.fromCharCode(...mac))}` });
}

describe("verifiedWebhook", () => {
  it("accepts Polar's signature and refuses a changed body, another secret, or a stale timestamp", async () => {
    const body = '{"type":"subscription.active"}';
    expect(await verifiedWebhook(SECRET, await signed(body), body, NOW)).toBe(true);
    expect(await verifiedWebhook(SECRET, await signed(body), body.replace("active", "revoked"), NOW)).toBe(false);
    expect(await verifiedWebhook(`whsec_${btoa("another-key")}`, await signed(body), body, NOW)).toBe(false);
    expect(await verifiedWebhook(SECRET, await signed(body, "msg_1", NOW / 1000 - 301), body, NOW)).toBe(false);
    const rotated = await signed(body);
    rotated.set("webhook-signature", `v1,bm90IGl0 ${rotated.get("webhook-signature")}`);
    expect(await verifiedWebhook(SECRET, rotated, body, NOW)).toBe(true);
  });
});

describe("what is for sale", () => {
  it("is nothing until its product, the token and the webhook secret are all set", () => {
    expect([sells(env, "plus"), sells(env, "hours")]).toEqual([true, true]);
    for (const unset of ["POLAR_TOKEN", "POLAR_WEBHOOK_SECRET"]) expect(sells({ ...env, [unset]: "" }, "plus"), unset).toBe(false);
    expect([sells({ ...env, POLAR_PACK_PRODUCT: "" }, "plus"), sells({ ...env, POLAR_PACK_PRODUCT: "" }, "hours")]).toEqual([true, false]);
  });
});

const customer = { id: "cus_9", external_id: ACCOUNT };

describe("subscriptionOf", () => {
  const event = (status: string, over: Record<string, unknown> = {}) => ({
    type: "subscription.updated",
    timestamp: "2026-12-17T09:00:01Z",
    data: {
      id: "sub_1", status, product_id: "prod_plus", created_at: "2026-12-17T08:59:00Z", modified_at: "2026-12-17T09:00:00Z", customer,
      current_period_start: "2026-12-17T09:00:00Z", current_period_end: "2027-01-17T09:00:00Z", cancel_at_period_end: false, ends_at: null, ...over,
    },
  });
  const end = Date.UTC(2027, 0, 17, 9);

  it("is active with its period, dated by its last change", () => {
    expect(subscriptionOf(env, event("active"))).toEqual({
      id: "sub_1", account: ACCOUNT, state: "active", period: { start: Date.UTC(2026, 11, 17, 9), end }, endsAt: null, customer: "cus_9", at: Date.UTC(2026, 11, 17, 9),
    });
    expect(subscriptionOf(env, event("trialing"))).toMatchObject({ state: "active" });
    expect(subscriptionOf(env, event("active", { modified_at: null }))).toMatchObject({ at: Date.UTC(2026, 11, 17, 8, 59) });
  });

  it("names when one cancelled for the end of its period stops", () => {
    expect(subscriptionOf(env, event("active", { cancel_at_period_end: true, ends_at: "2027-01-17T09:00:00Z" }))).toMatchObject({ state: "active", endsAt: end });
    expect(subscriptionOf(env, event("active", { cancel_at_period_end: true }))).toMatchObject({ endsAt: end });
  });

  it("waits for a failed payment, and has ended in every other state or for another product", () => {
    expect(subscriptionOf(env, event("past_due"))).toMatchObject({ state: "past_due" });
    for (const status of ["canceled", "unpaid", "paused", "incomplete", "incomplete_expired", "trial_ended", "a state of tomorrow"]) {
      expect(subscriptionOf(env, event(status)), status).toMatchObject({ state: "ended" });
    }
    expect(subscriptionOf(env, event("active", { product_id: "prod_other" }))).toMatchObject({ state: "ended" });
  });

  it("ignores other events and a customer that names no account of ours", () => {
    expect(subscriptionOf(env, { type: "order.paid", data: event("active").data })).toBeNull();
    for (const external_id of [null, "Robert'); DROP"]) expect(subscriptionOf(env, event("active", { customer: { id: "cus_9", external_id } }))).toBeNull();
    for (const body of [null, "text", {}, { type: "subscription.updated" }]) expect(subscriptionOf(env, body)).toBeNull();
  });
});

describe("packOrderOf", () => {
  const event = (status: string, over: Record<string, unknown> = {}) => ({
    type: "order.updated",
    timestamp: "2026-12-17T09:00:01Z",
    data: { id: "ord_1", status, product_id: "prod_pack", checkout_id: "chk_1", created_at: "2026-12-17T09:00:00Z", modified_at: null, customer, net_amount: 1000, refunded_amount: 0, ...over },
  });

  it("is worth 60 hours once paid, the share kept after a partial refund, and nothing before or after", () => {
    const seconds = (status: string, over = {}) => packOrderOf(env, event(status, over))!.seconds;
    expect(packOrderOf(env, event("paid"))).toEqual({ id: "ord_1", account: ACCOUNT, checkout: "chk_1", step: 3, seconds: 60 * 3600, at: Date.UTC(2026, 11, 17, 9) });
    expect(seconds("partially_refunded", { refunded_amount: 250 })).toBe(45 * 3600);
    for (const status of ["draft", "pending", "void", "refunded"]) expect(seconds(status), status).toBe(0);
  });

  it("orders two states of one moment by how far along they are", () => {
    const steps = ["pending", "paid", "partially_refunded", "refunded"].map((status) => packOrderOf(env, event(status))!.step);
    expect(steps).toEqual(steps.toSorted((a, b) => a - b));
  });

  it("ignores Plus's own orders, unknown states, and every order while no add-on is set up", () => {
    expect(packOrderOf(env, event("paid", { product_id: "prod_plus" }))).toBeNull();
    expect(packOrderOf(env, event("a state of tomorrow"))).toBeNull();
    expect(packOrderOf({ ...env, POLAR_PACK_PRODUCT: "" }, event("paid", { product_id: "" }))).toBeNull();
  });
});
