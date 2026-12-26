// Billing through Polar (A20): webhooks settle an account's plan and add-on hours, its Ledger counts work against them,
// and its Billing page reads its use and opens Polar's checkout or portal.
import { applyD1Migrations, createExecutionContext, env, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayContract } from "../src/contract";
import type { Env } from "../src/env";
import { FOUNDER, accountId } from "../src/identity";
import worker from "../src/index";
import { Ledger, ledger } from "../src/ledger";
import { machinePool } from "../src/machinepool";
import { switchBeta } from "../src/billing";
import { accountPlan } from "../src/directory";
import type { PlanView } from "../src/meter";

const DANA = accountId("aaaaaaaaaaaaaaaa");
const KEY = "a-test-signing-key-of-32-bytes!!";
const POLAR = { POLAR_TOKEN: "polar_oat_test", POLAR_PLUS_PRODUCT: "prod_plus", POLAR_PACK_PRODUCT: "prod_pack", POLAR_WEBHOOK_SECRET: `whsec_${btoa(KEY)}`, POLAR_API: "https://polar.test" };
const M = 60_000;
const H = 60 * M;
const DAY = 24 * H;
/** The day Dana buys Plus, and the period it then pays for: ahead of the real clock, which runs a due alarm at once. */
const YEAR = new Date().getUTCFullYear() + 1;
const BOUGHT = Date.UTC(YEAR, 2, 10, 8);
const RENEWS = Date.UTC(YEAR, 3, 10, 8);
const RESET = Date.UTC(YEAR, 3, 1);
const rpc = () => (exports as unknown as { GatewayRpc: GatewayContract }).GatewayRpc;
const book = () => ledger(env as unknown as Env, DANA);

let sent: { url: string; auth: string | null; body: Record<string, unknown> }[];
let polarDown: boolean;
let hoursBack: string[];
let deskDown: boolean;
let clock: { mockReturnValue(at: number): unknown };

const iso = (at: number) => new Date(at).toISOString();
const customer = (account: string) => ({ id: "cus_9", external_id: account });

async function post(body: string, id: string): Promise<number> {
  const at = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${at}.${body}`)));
  const request = new Request("https://gw.example.com/hooks/polar", {
    method: "POST",
    headers: { "webhook-id": id, "webhook-timestamp": String(at), "webhook-signature": `v1,${btoa(String.fromCharCode(...mac))}` },
    body,
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env as unknown as Env, ctx);
  await waitOnExecutionContext(ctx);
  return response.status;
}

function subscription(status: string, at: number, over: Record<string, unknown> = {}): Promise<number> {
  const data = {
    id: "sub_1", status, product_id: "prod_plus", created_at: iso(BOUGHT), modified_at: iso(at), customer: customer(DANA),
    current_period_start: iso(BOUGHT), current_period_end: iso(RENEWS), cancel_at_period_end: false, ends_at: null, ...over,
  };
  return post(JSON.stringify({ type: "subscription.updated", timestamp: iso(at), data }), `msg_${status}_${at}`);
}

function order(status: string, at: number, over: Record<string, unknown> = {}): Promise<number> {
  const data = {
    id: "ord_1", status, product_id: "prod_pack", checkout_id: "chk_1", created_at: iso(BOUGHT), modified_at: iso(at), customer: customer(DANA),
    net_amount: 1000, refunded_amount: 0, ...over,
  };
  return post(JSON.stringify({ type: "order.updated", timestamp: iso(at), data }), `msg_${status}_${at}`);
}

const row = () => env.DIRECTORY.prepare("SELECT plan, period_start, period_end, plan_ends_at, payment_due, polar_customer FROM accounts WHERE id = ?").bind(DANA).first();
let seq = 0;
const work = (bot: string, fromMs: number, toMs: number | null, as = ++seq) => book().recordWork({ bot, generation: 1, seq: as, fromMs, toMs });
const session = () => ledger(env as unknown as Env, DANA).createClientSession("phone", `cs2.${DANA}.`);
const at = (now: number) => void clock.mockReturnValue(now);
async function plan(): Promise<PlanView> {
  const view = await rpc().plan(await session());
  if ("error" in view) throw new Error(view.error);
  return view;
}

beforeEach(async () => {
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  await env.DIRECTORY.batch([
    env.DIRECTORY.prepare("DELETE FROM settings"),
    env.DIRECTORY.prepare("DELETE FROM subscriptions WHERE account = ?").bind(DANA),
    env.DIRECTORY.prepare("DELETE FROM accounts WHERE id = ?").bind(DANA),
    env.DIRECTORY.prepare("INSERT INTO accounts (id, email, name, created_at) VALUES (?, 'dana@example.com', 'Dana', 1)").bind(DANA),
  ]);
  Object.assign(env, POLAR);
  clock = vi.spyOn(Date, "now").mockReturnValue(BOUGHT);
  sent = [];
  polarDown = deskDown = false;
  hoursBack = [];
  await runInDurableObject(book(), async (instance, state) => {
    for (const table of ["awake", "work", "permits", "periods", "spans", "orders", "settings"]) state.storage.sql.exec(`DELETE FROM ${table}`);
    await state.storage.deleteAlarm();
    Object.assign((instance as unknown as { env: object }).env, POLAR, {
      NOTICES: {
        hoursBack: async (account: string) => {
          if (deskDown) throw new Error("Desk unavailable");
          hoursBack.push(account);
        },
      },
    });
  });
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://polar.test/")) return realFetch(input, init);
    sent.push({ url, auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
    if (polarDown) return new Response("unavailable", { status: 503 });
    if (url.endsWith("/v1/checkouts/")) return Response.json({ url: "https://polar.test/checkout/ch_1" }, { status: 201 });
    if (url.endsWith("/v1/customer-sessions/")) return Response.json({ customer_portal_url: "https://polar.test/portal/cs_1" }, { status: 201 });
    return new Response("unmocked", { status: 404 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(env, Object.fromEntries(Object.keys(POLAR).map((name) => [name, undefined])));
});

describe("a subscription's webhooks", () => {
  const onPlus = { plan: "plus", period_start: BOUGHT, period_end: RENEWS, plan_ends_at: null, payment_due: 0, polar_customer: "cus_9" };
  const onFree = { ...onPlus, plan: "free", period_start: null, period_end: null };

  it("give Plus with the period paid for, drop an event that comes late, and go back to Free once it ended", async () => {
    expect(await subscription("active", BOUGHT)).toBe(202);
    expect(await row()).toEqual(onPlus);
    expect(await plan()).toMatchObject({ plan: "plus", includedSeconds: 120 * 3600, usedSeconds: 0, running: 10, periodEnd: RENEWS });
    expect(await subscription("canceled", BOUGHT + 5 * DAY)).toBe(202);
    expect(await subscription("active", BOUGHT + 4 * DAY)).toBe(202);
    expect(await row()).toEqual(onFree);
  });

  it("keep Plus on a new subscription when the end of the last one arrives after it", async () => {
    await subscription("active", BOUGHT, { id: "sub_0", current_period_end: iso(BOUGHT + DAY) });
    await subscription("active", BOUGHT + 2 * DAY, { id: "sub_1" });
    await subscription("canceled", BOUGHT + DAY, { id: "sub_0" });
    expect(await row()).toEqual(onPlus);
  });

  it("keep a cancelled Plus to the end of the period paid for, and stop it there even if no event says so", async () => {
    await subscription("active", BOUGHT + DAY, { cancel_at_period_end: true, ends_at: iso(RENEWS) });
    expect(await row()).toEqual({ ...onPlus, plan_ends_at: RENEWS });
    at(RENEWS - 1);
    expect(await plan()).toMatchObject({ plan: "plus", endsAt: RENEWS });
    at(RENEWS);
    expect(await plan()).toMatchObject({ plan: "free", endsAt: null, running: 3 });
  });

  it("hold Plus back while a renewal's payment is due, and give it back with its use once paid", async () => {
    const next = { current_period_start: iso(RENEWS), current_period_end: iso(RENEWS + 31 * DAY) };
    await subscription("active", BOUGHT);
    await subscription("active", RENEWS, next);
    at(RENEWS + 2 * H);
    await work("garden", RENEWS, RENEWS + H);
    await subscription("past_due", RENEWS + 2 * H, next);
    expect(await plan()).toMatchObject({ plan: "free", paymentDue: true, usedSeconds: 0, offers: { plus: false, hours: false, manage: true } });
    at(RENEWS + 4 * H);
    await work("garden", RENEWS + 2 * H, RENEWS + 3 * H);
    await subscription("active", RENEWS + 4 * H, next);
    expect(await plan()).toMatchObject({ plan: "plus", paymentDue: false, usedSeconds: 3600 });
  });

  it("are refused unsigned, never change the founder's plan, and leave an account nobody has alone", async () => {
    const forged = new Request("https://gw.example.com/hooks/polar", { method: "POST", body: "{}" });
    expect((await worker.fetch(forged, env as unknown as Env, createExecutionContext())).status).toBe(401);
    expect(await subscription("active", BOUGHT, { customer: customer(FOUNDER) })).toBe(202);
    expect(await env.DIRECTORY.prepare("SELECT plan FROM accounts WHERE id = ?").bind(FOUNDER).first("plan")).toBe("founder");
    expect(await subscription("active", BOUGHT, { customer: customer("zzzzzzzzzzzzzzzz") })).toBe(202);
    await env.DIRECTORY.prepare("DELETE FROM subscriptions WHERE account = ?").bind(FOUNDER).run();
  });

  it("ask Polar to send an event again when it could not be settled, and settle it then", async () => {
    vi.spyOn(Ledger.prototype, "settleOrder").mockRejectedValueOnce(new Error("Ledger unavailable"));
    await subscription("active", BOUGHT);
    expect(await order("paid", BOUGHT)).toBe(500);
    expect(await order("paid", BOUGHT)).toBe(202);
    expect((await plan()).addOnSeconds).toBe(60 * 3600);
  });
});

describe("compute hours", () => {
  it("upgrades an existing usage view without losing or duplicating historical rows", async () => {
    await work("garden-2", BOUGHT - 2 * H, BOUGHT - H);
    await work("garden-2", BOUGHT, BOUGHT + 10_000);
    await book().observed("old", 1, BOUGHT - DAY, BOUGHT - DAY + 30_000);
    await runInDurableObject(book(), (_, state) => {
      state.storage.sql.exec(`DROP VIEW usage_intervals;
        CREATE VIEW usage_intervals AS SELECT bot, from_ms, to_ms FROM awake WHERE legacy = 1
        UNION ALL SELECT bot, from_ms, to_ms FROM work WHERE to_ms IS NOT NULL`);
      new Ledger(state, env as unknown as Env);
      new Ledger(state, env as unknown as Env);
    });
    at(BOUGHT + M);
    expect(await rpc().meteredBotIds(DANA)).toEqual(["garden-2", "old"]);
    const view = await rpc().plan(await session(), { "garden-2": BOUGHT });
    expect(view).toMatchObject({ usedSeconds: 3610, byBot: [{ bot: null, seconds: 3600 }, { bot: "garden-2", seconds: 10 }] });
    expect(await rpc().plan(await session(), {})).toMatchObject({ usedSeconds: 3610, byBot: [{ bot: null, seconds: 3610 }] });
  });

  it("keeps an earlier bot's time in the total when its id has already been reused", async () => {
    const token = await session();
    const created = { garden: BOUGHT };
    await runInDurableObject(book(), (_, state) => {
      state.storage.sql.exec("INSERT INTO awake (bot, generation, from_ms, to_ms) VALUES ('garden', 1, ?, ?)", BOUGHT - DAY, BOUGHT - DAY + 489_266);
    });
    expect(await rpc().plan(token, created)).toMatchObject({ usedSeconds: 489, byBot: [{ bot: null, seconds: 489 }] });
    await work("garden", BOUGHT, BOUGHT + 17_788);
    await book().permit(DANA, "garden", BOUGHT + 18_086);
    await work("garden", BOUGHT + 18_086, null, 7);
    at(BOUGHT + 37_894);
    expect(await rpc().plan(token, created)).toMatchObject({
      usedSeconds: 527, byBot: [{ bot: null, seconds: 489 }, { bot: "garden", seconds: 38 }],
    });
    await work("garden", BOUGHT + 18_086, BOUGHT + 39_012, 7);
    await book().observed("garden", 2, BOUGHT + 18_086, BOUGHT + 39_012);
    at(BOUGHT + H);
    expect(await rpc().plan(token, created)).toMatchObject({
      usedSeconds: 528, byBot: [{ bot: null, seconds: 489 }, { bot: "garden", seconds: 39 }],
    });
  });

  it("separates past work and hourly program use but keeps programs run in the bot's first hour", async () => {
    const token = await session();
    const created = { garden: BOUGHT + M };
    await work("garden", BOUGHT - H, BOUGHT - H + 2_000);
    await book().program(DANA, "garden", "earlier", BOUGHT - H);
    await book().program(DANA, "garden", "today", BOUGHT + 2 * M);
    at(BOUGHT + 3 * M);
    expect(await rpc().plan(token, created)).toMatchObject({
      usedSeconds: 124, byBot: [{ bot: null, seconds: 63 }, { bot: "garden", seconds: 61 }],
    });
  });

  it("count a bot's overlapping work once and different bots' apart, to the second, beside what was metered before", async () => {
    await runInDurableObject(book(), (_, state) => void state.storage.sql.exec("INSERT INTO awake (bot, generation, from_ms, to_ms) VALUES ('earlier', 1, ?, ?)", BOUGHT - H, BOUGHT - H + 15_000));
    await work("garden", BOUGHT, null, 1);
    await work("garden", BOUGHT, BOUGHT + 15 * M, 1);
    await work("garden", BOUGHT, BOUGHT + 15 * M, 1);
    await work("notes", BOUGHT + 5 * M, BOUGHT + 10 * M + 500);
    await book().observed("garden", 1, BOUGHT, BOUGHT + 40 * M);
    at(BOUGHT + H);
    expect(await book().meterState(DANA, Date.now())).toMatchObject({
      usedSeconds: 20 * 60 + 16, heldSeconds: 0, runningSeconds: 0,
      byBot: [{ bot: "garden", seconds: 900 }, { bot: "notes", seconds: 301 }, { bot: "earlier", seconds: 15 }],
    });
  });

  it("split work that runs across the reset between the two periods", async () => {
    at(RESET - H);
    expect((await plan()).usedSeconds).toBe(0);
    await work("garden", RESET - 20 * M, RESET + 10 * M);
    at(RESET - 1);
    expect(await plan()).toMatchObject({ usedSeconds: 20 * 60, periodEnd: RESET });
    at(RESET + H);
    expect(await plan()).toMatchObject({ usedSeconds: 10 * 60, periodEnd: Date.UTC(YEAR, 4, 1) });
  });

  it("give one month of Free once, however often Plus came in between", async () => {
    await work("garden", BOUGHT - 14 * H, BOUGHT - 2 * H);
    expect((await plan()).usedSeconds).toBe(12 * 3600);
    await subscription("active", BOUGHT);
    at(BOUGHT + 5 * H);
    await work("garden", BOUGHT, BOUGHT + 5 * H);
    expect(await plan()).toMatchObject({ plan: "plus", usedSeconds: 5 * 3600 });
    await subscription("canceled", BOUGHT + 5 * H);
    expect(await plan()).toMatchObject({ plan: "free", usedSeconds: 12 * 3600 });
    at(BOUGHT + 7 * H);
    await work("garden", BOUGHT + 5 * H, BOUGHT + 7 * H);
    expect(await plan()).toMatchObject({ plan: "free", usedSeconds: 14 * 3600 });
  });

  it("keep the terms a period opened with, and promise no time twice", async () => {
    await plan();
    await runInDurableObject(book(), (_, state) => void state.storage.sql.exec("UPDATE periods SET included_ms = ?", 20 * H));
    expect((await plan()).includedSeconds).toBe(20 * 3600);
    await work("garden", BOUGHT - 21 * H, BOUGHT - H - 3 * M);
    const answers = await Promise.all(["a", "b", "c"].map((bot) => book().permit(DANA, bot, Date.now())));
    const promised = answers.reduce((sum, a) => sum + (a.ok ? a.until - Date.now() : 0), 0);
    expect(answers.map((a) => a.ok)).toEqual([true, true, false]);
    expect(promised).toBe(3 * M);
    expect(await book().permit(DANA, "a", Date.now())).toMatchObject({ ok: false });
  });

  it("extend a permit asked for twice only once, and free what was given back", async () => {
    const first = await book().permit(DANA, "garden", Date.now());
    expect(await book().permit(DANA, "garden", Date.now())).toEqual(first);
    expect(first).toEqual({ ok: true, until: BOUGHT + 15 * M, running: 3 });
    expect((await book().meterState(DANA, Date.now())).heldSeconds).toBe(900);
    await book().releasePermit("garden", BOUGHT + 14 * M);
    expect((await book().meterState(DANA, Date.now())).heldSeconds).toBe(900);
    await book().releasePermit("garden", BOUGHT + 15 * M);
    expect((await book().meterState(DANA, Date.now())).heldSeconds).toBe(0);
  });

  it("keep counting use whose end is still to come up to the end of its stretch, however late it arrives, and hold no more", async () => {
    await book().permit(DANA, "garden", BOUGHT);
    await work("garden", BOUGHT, null, 1);
    await book().observed("garden", 1, BOUGHT, BOUGHT + 5 * M);
    for (const later of [6 * M, 3 * H]) {
      at(BOUGHT + later);
      expect(await book().meterState(DANA, Date.now())).toMatchObject({ usedSeconds: 0, runningSeconds: 300, heldSeconds: 300 });
    }
    await work("garden", BOUGHT, BOUGHT + 5 * M, 1);
    expect(await book().meterState(DANA, Date.now())).toMatchObject({ usedSeconds: 300, runningSeconds: 0, heldSeconds: 0 });
  });
});

describe("add-on hours", () => {
  it("arrive once a payment succeeded, once however often Polar says so, and outlast the period they were bought in", async () => {
    await subscription("active", BOUGHT);
    at(BOUGHT + 10 * DAY);
    await work("garden", BOUGHT, BOUGHT + 120 * H);
    expect(await book().permit(DANA, "garden", Date.now())).toMatchObject({ ok: false, message: "This month’s 120 compute hours on Plus are used up. Add 60 hours to go on now.", resetsAt: RENEWS });
    await order("pending", BOUGHT + 10 * DAY);
    expect(await plan()).toMatchObject({ addOnSeconds: 0, credited: [] });
    for (const status of ["paid", "paid", "pending"]) await order(status, BOUGHT + 10 * DAY + 1000);
    expect(await plan()).toMatchObject({ usedSeconds: 120 * 3600, addOnSeconds: 60 * 3600, credited: ["chk_1"] });
    expect(await book().permit(DANA, "garden", Date.now())).toMatchObject({ ok: true });

    at(BOUGHT + 12 * DAY);
    await work("garden", BOUGHT + 10 * DAY, BOUGHT + 10 * DAY + 20 * H);
    await book().releasePermit("garden", BOUGHT + 10 * DAY + 15 * M);
    expect(await plan()).toMatchObject({ usedSeconds: 140 * 3600, addOnSeconds: 40 * 3600 });
    at(RENEWS + H);
    await subscription("active", RENEWS, { current_period_start: iso(RENEWS), current_period_end: iso(RENEWS + 31 * DAY) });
    expect(await plan()).toMatchObject({ usedSeconds: 0, includedSeconds: 120 * 3600, addOnSeconds: 40 * 3600, periodEnd: RENEWS + 31 * DAY });
    await work("notes", RENEWS - 2 * H, RENEWS - H);
    expect((await plan()).addOnSeconds).toBe(39 * 3600);
  });

  it("follow refunds in any order, take back only what is unused, and leave no debt for the next order", async () => {
    await subscription("active", BOUGHT);
    await order("refunded", BOUGHT + 2000, { refunded_amount: 1000 });
    await order("paid", BOUGHT + 1000);
    expect((await plan()).addOnSeconds).toBe(0);
    await order("paid", BOUGHT, { id: "ord_2", checkout_id: "chk_2" });
    await order("partially_refunded", BOUGHT + 1000, { id: "ord_2", checkout_id: "chk_2", refunded_amount: 500 });
    expect((await plan()).addOnSeconds).toBe(30 * 3600);
    at(BOUGHT + 10 * DAY);
    await work("garden", BOUGHT, BOUGHT + 140 * H);
    expect((await plan()).addOnSeconds).toBe(10 * 3600);
    await order("refunded", BOUGHT + 10 * DAY, { id: "ord_2", checkout_id: "chk_2", refunded_amount: 1000 });
    expect((await plan()).addOnSeconds).toBe(0);
    await order("paid", BOUGHT + 10 * DAY, { id: "ord_3", checkout_id: "chk_3" });
    expect((await plan()).addOnSeconds).toBe(60 * 3600);
  });

  it("stay the account's own when Plus ends", async () => {
    await subscription("active", BOUGHT);
    await order("paid", BOUGHT);
    await subscription("canceled", BOUGHT + DAY);
    at(BOUGHT + DAY);
    expect(await plan()).toMatchObject({ plan: "free", addOnSeconds: 60 * 3600, offers: { plus: true, hours: false } });
  });
});

describe("going on after a pause", () => {
  const refuse = async () => {
    await work("garden", BOUGHT - 15 * H, BOUGHT);
    expect(await book().permit(DANA, "garden", Date.now())).toMatchObject({ ok: false });
  };
  const alarmAt = () => runInDurableObject(book(), (_, state) => state.storage.getAlarm());

  it("tells the Desk once Plus is bought, again until it heard, and then no more", async () => {
    await refuse();
    expect(await alarmAt()).toBe(RESET);
    await subscription("active", BOUGHT);
    deskDown = true;
    await runDurableObjectAlarm(book());
    expect(hoursBack).toEqual([]);
    expect(await alarmAt()).toBe(BOUGHT + M);
    deskDown = false;
    await runDurableObjectAlarm(book());
    expect(hoursBack).toEqual([DANA]);
    expect(await alarmAt()).toBeNull();
    await order("paid", BOUGHT);
    expect(await alarmAt()).toBeNull();
  });

  it("tells the Desk when the hours reset, and not while there are none", async () => {
    await refuse();
    at(BOUGHT + DAY);
    await runDurableObjectAlarm(book());
    expect(hoursBack).toEqual([]);
    at(RESET);
    await runDurableObjectAlarm(book());
    expect(hoursBack).toEqual([DANA]);
  });

  it("tells the Desk after a program in the cloud was refused too", async () => {
    await work("garden", BOUGHT - 15 * H, BOUGHT);
    expect(await book().program(DANA, "garden", "seats", Date.now())).toMatchObject({ ok: false, resetsAt: RESET });
    await subscription("active", BOUGHT);
    await runDurableObjectAlarm(book());
    expect(hoursBack).toEqual([DANA]);
  });

  it("says nothing to a Desk that was never refused", async () => {
    await subscription("active", BOUGHT);
    expect(await alarmAt()).toBeNull();
  });
});

describe("the beta", () => {
  const beta = (on: boolean) => switchBeta(env as unknown as Env, on);
  const share = () => runInDurableObject(machinePool(env as unknown as Env), (_, state) =>
    state.storage.sql.exec<{ running: number }>("SELECT running FROM shares WHERE account = ?", DANA).toArray()[0]?.running);

  it("runs from the first deploy, puts whoever pays for no plan on Plus, and sells them nothing", async () => {
    expect(env.TEST_MIGRATIONS.flatMap((m) => m.queries).join()).toContain("VALUES ('beta', 'on')");
    await beta(true);
    expect(await plan()).toEqual({
      plan: "plus", name: "Plus", periodEnd: RESET, endsAt: null, paymentDue: false, beta: true, usedSeconds: 0, includedSeconds: 120 * 3600, addOnSeconds: 0,
      running: 10, byBot: [], credited: [], offers: { plus: false, hours: false, manage: false },
    });
    expect(await share()).toBe(10);
    for (const what of ["plus", "hours", "manage"] as const) expect(await rpc().billingLink(await session(), "https://app.example.com/", what)).toHaveProperty("error");
    expect(sent).toEqual([]);
    await work("garden", BOUGHT - 120 * H, BOUGHT);
    expect(await book().permit(DANA, "garden", Date.now())).toMatchObject({ ok: false, message: "This month’s 120 compute hours on Plus are used up." });
  });

  it("puts them back on Free the moment it ends, with a whole month of Free however much they used", async () => {
    await beta(true);
    at(BOUGHT + 40 * H);
    await work("garden", BOUGHT, BOUGHT + 40 * H);
    expect(await plan()).toMatchObject({ plan: "plus", usedSeconds: 40 * 3600 });
    await beta(false);
    expect(await plan()).toMatchObject({ plan: "free", name: "Free", beta: false, usedSeconds: 0, includedSeconds: 15 * 3600, running: 3, offers: { plus: true, hours: false, manage: false } });
    expect(await share()).toBe(3);
    expect(await book().permit(DANA, "garden", Date.now())).toMatchObject({ ok: true, running: 3 });
    at(BOUGHT + 56 * H);
    await work("garden", BOUGHT + 40 * H, BOUGHT + 55 * H);
    expect(await book().permit(DANA, "garden", Date.now())).toMatchObject({ ok: false, message: "This month’s 15 compute hours on Free are used up. Upgrade to Plus to go on now." });
  });

  it("leaves a paid Plus and the founder as they are", async () => {
    await subscription("active", BOUGHT);
    for (const on of [true, false]) {
      await beta(on);
      expect(await plan()).toMatchObject({ plan: "plus", beta: false, periodEnd: RENEWS, offers: { plus: false, hours: true, manage: true } });
      expect(await accountPlan(env as unknown as Env, FOUNDER)).toMatchObject({ plan: "founder", beta: false });
    }
  });

  it("lets those go on who were out of hours when it starts", async () => {
    await work("garden", BOUGHT - 15 * H, BOUGHT);
    expect(await book().permit(DANA, "garden", Date.now())).toMatchObject({ ok: false });
    await beta(true);
    await runDurableObjectAlarm(book());
    expect(hoursBack).toEqual([DANA]);
    expect(await book().permit(DANA, "garden", Date.now())).toMatchObject({ ok: true, running: 10 });
  });

  it("switches for everyone else when one account cannot be told, which goes by it from its next permit", async () => {
    vi.spyOn(Ledger.prototype, "planChanged").mockRejectedValueOnce(new Error("Ledger unavailable"));
    await beta(true);
    expect(await book().permit(DANA, "garden", Date.now())).toMatchObject({ ok: true, running: 10 });
  });
});

describe("the Billing page", () => {
  const PAGE = "https://app.example.com/settings/billing";

  it("shows Free's use and opens the checkout for Plus, with the account as the customer", async () => {
    const token = await session();
    expect(await plan()).toEqual({
      plan: "free", name: "Free", periodEnd: RESET, endsAt: null, paymentDue: false, beta: false, usedSeconds: 0, includedSeconds: 15 * 3600, addOnSeconds: 0,
      running: 3, byBot: [], credited: [], offers: { plus: true, hours: false, manage: false },
    });
    expect(await rpc().billingLink(token, PAGE)).toEqual({ url: "https://polar.test/checkout/ch_1" });
    expect(sent).toEqual([{
      url: "https://polar.test/v1/checkouts/", auth: "Bearer polar_oat_test",
      body: { products: ["prod_plus"], external_customer_id: DANA, customer_email: "dana@example.com", success_url: `${PAGE}?bought=plus&checkout={CHECKOUT_ID}`, return_url: PAGE },
    }]);
    expect(await rpc().billingLink(token, PAGE, "hours")).toEqual({ error: "This account cannot add hours right now." });
    expect(await rpc().billingLink(token, PAGE, "manage")).toEqual({ error: "This account has nothing to manage yet." });
    expect(await rpc().billingLink(token, "javascript:alert(1)")).toEqual({ error: "No page to come back to." });
    expect(sent).toHaveLength(1);
  });

  it("on Plus sells add-on hours, and opens the portal rather than a second subscription", async () => {
    await subscription("active", BOUGHT);
    const token = await session();
    expect((await plan()).offers).toEqual({ plus: false, hours: true, manage: true });
    expect(await rpc().billingLink(token, PAGE, "hours")).toEqual({ url: "https://polar.test/checkout/ch_1" });
    expect(sent.at(-1)!.body).toMatchObject({ products: ["prod_pack"], external_customer_id: DANA, success_url: `${PAGE}?bought=hours&checkout={CHECKOUT_ID}` });
    for (const what of ["plus", "manage"] as const) expect(await rpc().billingLink(token, PAGE, what)).toEqual({ url: "https://polar.test/portal/cs_1" });
    expect(sent.at(-1)!.body).toEqual({ external_customer_id: DANA, return_url: PAGE });
  });

  it("offers nothing until Polar is set up, and says so when it does not answer", async () => {
    const token = await session();
    polarDown = true;
    expect(await rpc().billingLink(token, PAGE)).toEqual({ error: "Polar did not answer. Try again in a minute." });
    Object.assign(env, { POLAR_TOKEN: undefined });
    expect((await plan()).offers).toEqual({ plus: false, hours: false, manage: false });
    expect(await rpc().billingLink(token, PAGE)).toEqual({ error: "Billing is not set up yet." });
  });

  it("forecasts from the last seven days once there are that many", async () => {
    await work("garden", BOUGHT - 3 * DAY, BOUGHT - 3 * DAY + 7 * H);
    expect(await plan()).not.toHaveProperty("forecast");
    await work("garden", BOUGHT - 9 * DAY, BOUGHT - 9 * DAY + H);
    expect((await plan()).forecast).toEqual({ runsOutAt: BOUGHT + 7 * DAY });
    await subscription("active", BOUGHT);
    expect((await plan()).forecast).toEqual({ runsOutAt: null });
  });
});
