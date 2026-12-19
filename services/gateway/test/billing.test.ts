// Billing through Polar (A20): webhooks set an account's plan, the Ledger sends each closed hour's awake minutes, and
// the account's Plan section reads its use, sets its cap, and opens Polar's checkout or portal.
import { applyD1Migrations, createExecutionContext, env, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayContract } from "../src/contract";
import type { Env } from "../src/env";
import { FOUNDER, accountId } from "../src/identity";
import { ledger } from "../src/ledger";
import worker from "../src/index";

const DANA = accountId("aaaaaaaaaaaaaaaa");
const KEY = "a-test-signing-key-of-32-bytes!!";
const POLAR = { POLAR_TOKEN: "polar_oat_test", POLAR_PLUS_PRODUCT: "prod_plus", POLAR_WEBHOOK_SECRET: `whsec_${btoa(KEY)}`, POLAR_API: "https://polar.test" };
const H = 3_600_000;
const rpc = () => (exports as unknown as { GatewayRpc: GatewayContract }).GatewayRpc;

type Sent = { url: string; auth: string | null; body: Record<string, unknown> };
let sent: Sent[];
let polarDown: boolean;

async function signed(body: string, id: string): Promise<Request> {
  const at = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${at}.${body}`)));
  return new Request("https://gw.example.com/hooks/polar", {
    method: "POST",
    headers: { "webhook-id": id, "webhook-timestamp": String(at), "webhook-signature": `v1,${btoa(String.fromCharCode(...mac))}` },
    body,
  });
}

async function deliver(type: string, status: string, modifiedAt: string, account: string = DANA): Promise<number> {
  const body = JSON.stringify({
    type,
    timestamp: modifiedAt,
    data: {
      status, product_id: "prod_plus", modified_at: modifiedAt, customer: { id: "cus_9", external_id: account },
      current_period_start: "2026-12-10T08:00:00Z", current_period_end: "2027-01-10T08:00:00Z",
    },
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch(await signed(body, `msg_${type}_${modifiedAt}`), env as unknown as Env, ctx);
  await waitOnExecutionContext(ctx);
  return response.status;
}

const account = () => env.DIRECTORY.prepare("SELECT plan, period_start, period_end, polar_customer, monthly_cap_usd FROM accounts WHERE id = ?").bind(DANA).first();
const session = () => ledger(env as unknown as Env, DANA).createClientSession("phone", `cs2.${DANA}.`);

beforeEach(async () => {
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  await env.DIRECTORY.prepare("DELETE FROM accounts WHERE id = ?").bind(DANA).run();
  await env.DIRECTORY.prepare("INSERT INTO accounts (id, email, name, created_at) VALUES (?, 'dana@example.com', 'Dana', 1)").bind(DANA).run();
  await runInDurableObject(ledger(env as unknown as Env, DANA), (_, state) => void state.storage.sql.exec("DELETE FROM awake; DELETE FROM work; DELETE FROM permits; DELETE FROM awake_sent; DELETE FROM settings"));
  Object.assign(env, POLAR);
  sent = [];
  polarDown = false;
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://polar.test/")) return realFetch(input, init);
    sent.push({ url, auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
    if (polarDown) return new Response("unavailable", { status: 503 });
    if (url.endsWith("/v1/checkouts/")) return Response.json({ url: "https://polar.test/checkout/ch_1" }, { status: 201 });
    if (url.endsWith("/v1/customer-sessions/")) return Response.json({ customer_portal_url: "https://polar.test/portal/cs_1" }, { status: 201 });
    if (url.endsWith("/v1/events/ingest")) return Response.json({ inserted: 1, duplicates: 0 });
    return new Response("unmocked", { status: 404 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(env, { POLAR_TOKEN: undefined, POLAR_PLUS_PRODUCT: undefined, POLAR_WEBHOOK_SECRET: undefined, POLAR_API: undefined });
});

describe("Polar's webhook", () => {
  it("sets Plus with the subscription's period, ignores one delivered late, and goes back to Free once it is revoked", async () => {
    expect(await deliver("subscription.active", "active", "2026-12-10T08:00:00Z")).toBe(202);
    const plus = { plan: "plus", period_start: Date.UTC(2026, 11, 10, 8), period_end: Date.UTC(2027, 0, 10, 8), polar_customer: "cus_9", monthly_cap_usd: null };
    expect(await account()).toEqual(plus);
    expect(await deliver("subscription.revoked", "canceled", "2027-01-10T08:00:00Z")).toBe(202);
    expect(await deliver("subscription.updated", "active", "2026-12-20T08:00:00Z")).toBe(202);
    expect(await account()).toEqual({ ...plus, plan: "free", period_start: null, period_end: null });
  });

  it("refuses an unsigned delivery and never changes the founder's plan", async () => {
    const forged = new Request("https://gw.example.com/hooks/polar", { method: "POST", body: "{}" });
    expect((await worker.fetch(forged, env as unknown as Env, createExecutionContext())).status).toBe(401);
    expect(await deliver("subscription.active", "active", "2026-12-10T08:00:00Z", FOUNDER)).toBe(202);
    expect(await env.DIRECTORY.prepare("SELECT plan FROM accounts WHERE id = ?").bind(FOUNDER).first("plan")).toBe("founder");
  });
});

describe("the hourly awake minutes", () => {
  // Ahead of the clock: recordWork() sets an alarm for the hour's end, and one already due sends before the spec asks.
  const base = Math.floor(Date.now() / H) * H + 24 * H;
  const closes = (hour: number) => new Date((hour + 1) * H - 1000).toISOString();
  async function onPlus(at = base) {
    await env.DIRECTORY.prepare("UPDATE accounts SET plan = 'plus', period_start = ?, period_end = ? WHERE id = ?").bind(at - 7 * 24 * H, at + 23 * 24 * H, DANA).run();
    await ledger(env as unknown as Env, DANA).permit(DANA, "garden", at);
  }
  const work = (bot: string, fromMs: number, toMs: number | null, seq = 1) =>
    ledger(env as unknown as Env, DANA).recordWork({ bot, generation: 1, seq, fromMs, toMs });
  const send = (now: number) => ledger(env as unknown as Env, DANA).sendAwake(DANA, now);
  const events = () => sent.filter((s) => s.url.endsWith("/v1/events/ingest")).flatMap((s) => s.body.events as Record<string, unknown>[]);

  it("keeps historical usage, counts only work on new wakes and never rounds up each turn for Polar", async () => {
    await onPlus();
    const accountLedger = ledger(env as unknown as Env, DANA);
    await runInDurableObject(accountLedger, (_, state) => {
      state.storage.sql.exec("INSERT INTO awake (bot, generation, from_ms, to_ms) VALUES ('earlier', 1, ?, ?)", base, base + 15_000);
    });
    await work("garden", base + 20_000, base + 30_000);
    await work("garden", base + 20_000, null);
    await work("garden", base + 20_000, base + 30_000);
    await work("garden", base + 60_000, base + 95_100, 3);
    await accountLedger.observed("garden", 1, base, base + 300_000);
    expect(await accountLedger.meterState(DANA, base + 600_000)).toMatchObject({
      usedSeconds: 60, heldSeconds: 0, runningSeconds: 0, byBot: [{ bot: "garden", seconds: 45 }, { bot: "earlier", seconds: 15 }],
    });
    expect(await send(base + H)).toEqual([{ hour: base / H, minutes: 1 }]);
    expect(await send(base + 2 * H)).toEqual([]);
    expect(events()).toHaveLength(1);
  });

  it("sends each closed hour once, and carries a stretch recorded after its hour went out into the next one", async () => {
    await onPlus();
    await work("garden", base, base + 90 * 60_000);
    expect(await send(base + 2 * H + 60_000)).toEqual([{ hour: base / H, minutes: 60 }, { hour: base / H + 1, minutes: 30 }]);
    await work("notes", base + 10 * 60_000, base + 40 * 60_000);
    expect(await send(base + 2 * H + 120_000)).toEqual([]);
    expect(await send(base + 3 * H + 60_000)).toEqual([{ hour: base / H + 2, minutes: 30 }]);
    expect(events()).toEqual([
      { name: "bot.awake", external_customer_id: DANA, external_id: `${DANA}:${base / H}`, timestamp: closes(base / H), metadata: { minutes: 60 } },
      { name: "bot.awake", external_customer_id: DANA, external_id: `${DANA}:${base / H + 1}`, timestamp: closes(base / H + 1), metadata: { minutes: 30 } },
      { name: "bot.awake", external_customer_id: DANA, external_id: `${DANA}:${base / H + 2}`, timestamp: closes(base / H + 2), metadata: { minutes: 30 } },
    ]);
    expect(sent.every((s) => s.auth === "Bearer polar_oat_test")).toBe(true);
  });

  it("sends nothing for a Free account, and keeps an hour Polar did not take for the alarm to try again", async () => {
    const hourAgo = Math.floor(Date.now() / H) * H - 2 * H;
    await ledger(env as unknown as Env, DANA).permit(DANA, "garden", hourAgo);
    await work("garden", hourAgo, hourAgo + 30 * 60_000);
    expect(await send(Date.now())).toEqual([]);
    expect(sent).toEqual([]);
    // Down before the account turns Plus: the alarm recordWork() set is already due, and it may run at any moment.
    polarDown = true;
    await onPlus(hourAgo);
    await runInDurableObject(ledger(env as unknown as Env, DANA), (_, state) => state.storage.setAlarm(Date.now() + 60_000));
    await runDurableObjectAlarm(ledger(env as unknown as Env, DANA));
    const after = await runInDurableObject(ledger(env as unknown as Env, DANA), async (_, state) => ({
      sent: state.storage.sql.exec("SELECT hour FROM awake_sent").toArray(),
      retry: await state.storage.getAlarm(),
    }));
    expect(after.sent).toEqual([]);
    expect(after.retry).not.toBeNull();
    polarDown = false;
    expect(await send(Date.now())).toEqual([{ hour: hourAgo / H, minutes: 30 }]);
  });
});

describe("the Plan section", () => {
  it("shows Free's use and opens Polar's checkout for Plus, with the account as the customer", async () => {
    const token = await session();
    expect(await rpc().plan(token)).toMatchObject({ plan: "free", name: "Free", usedSeconds: 0, includedSeconds: 15 * 3600, overageUsdPerHour: null, capUsd: null, billing: true });
    expect(await rpc().billingLink(token, "https://app.example.com/settings")).toEqual({ url: "https://polar.test/checkout/ch_1" });
    expect(sent.map((s) => [s.url, s.body])).toEqual([
      ["https://polar.test/v1/checkouts/", { products: ["prod_plus"], external_customer_id: DANA, customer_email: "dana@example.com", success_url: "https://app.example.com/settings", return_url: "https://app.example.com/settings" }],
    ]);
    expect(await rpc().setCap(token, 5)).toEqual({ error: "A cap is for extra hours on Plus." });
  });

  it("on Plus sets the cap in cents, refuses a nonsense one, and opens the portal", async () => {
    await env.DIRECTORY.prepare("UPDATE accounts SET plan = 'plus' WHERE id = ?").bind(DANA).run();
    const token = await session();
    expect(await rpc().setCap(token, 3.456)).toMatchObject({ plan: "plus", capUsd: 3.46, overageUsdPerHour: 0.15 });
    expect(await rpc().setCap(token, -1)).toEqual({ error: "A cap is an amount from $0 to $500." });
    expect(await rpc().setCap(token, 0)).toMatchObject({ capUsd: null });
    expect(await rpc().billingLink(token, "https://app.example.com/settings")).toEqual({ url: "https://polar.test/portal/cs_1" });
    expect(sent.at(-1)!.body).toEqual({ external_customer_id: DANA, return_url: "https://app.example.com/settings" });
  });

  it("says billing is not set up when Polar is not configured", async () => {
    Object.assign(env, { POLAR_TOKEN: undefined });
    const token = await session();
    expect(await rpc().plan(token)).toMatchObject({ billing: false });
    expect(await rpc().billingLink(token, "https://app.example.com/settings")).toEqual({ error: "Billing is not set up yet." });
  });
});
