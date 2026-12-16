// Polar's side of billing: which webhooks are Polar's own, and what a subscription event says the account's plan is.
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { planVerdict, verifiedWebhook } from "../src/polar";

const SECRET = `whsec_${btoa("a-test-signing-key-of-32-bytes!!")}`;
const NOW = Date.UTC(2026, 11, 17, 9);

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

describe("planVerdict", () => {
  const env = { POLAR_PLUS_PRODUCT: "prod_plus" } as Env;
  const subscription = (status: string, extra: Record<string, unknown> = {}) => ({
    type: "subscription.updated",
    timestamp: "2026-12-17T09:00:01Z",
    data: {
      status, product_id: "prod_plus", modified_at: "2026-12-17T09:00:00Z", customer: { id: "cus_9", external_id: "aaaaaaaaaaaaaaaa" },
      current_period_start: "2026-12-17T09:00:00Z", current_period_end: "2027-01-17T09:00:00Z", ...extra,
    },
  });

  it("gives Plus with the subscription's period while it is active, cancelling at its end, or retrying a payment", () => {
    const plus = { account: "aaaaaaaaaaaaaaaa", plan: "plus", period: { start: Date.UTC(2026, 11, 17, 9), end: Date.UTC(2027, 0, 17, 9) }, customer: "cus_9", at: Date.UTC(2026, 11, 17, 9) };
    expect(planVerdict(env, subscription("active"))).toEqual(plus);
    expect(planVerdict(env, subscription("active", { cancel_at_period_end: true }))).toEqual(plus);
    expect(planVerdict(env, subscription("past_due"))).toEqual(plus);
  });

  it("goes back to Free once the subscription ended, or for another product", () => {
    expect(planVerdict(env, subscription("canceled"))).toMatchObject({ plan: "free", period: null });
    expect(planVerdict(env, subscription("active", { product_id: "prod_other" }))).toMatchObject({ plan: "free", period: null });
  });

  it("ignores other events and a customer that names no account of ours", () => {
    expect(planVerdict(env, { type: "order.paid", data: {} })).toBeNull();
    expect(planVerdict(env, subscription("active", { customer: { id: "cus_9", external_id: null } }))).toBeNull();
    expect(planVerdict(env, subscription("active", { customer: { id: "cus_9", external_id: "Robert'); DROP" } }))).toBeNull();
  });
});
