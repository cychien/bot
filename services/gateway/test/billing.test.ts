// Billing through Polar (A20): webhooks settle an account's plan, its Ledger counts work against it, and its Billing
// page reads its use and opens Polar's checkout or portal.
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
import { GB, type PlanView } from "../src/meter";
import type { AccountData, HoursNotice, SpaceNotice } from "../src/machine";

const DANA = accountId("aaaaaaaaaaaaaaaa");
const KEY = "a-test-signing-key-of-32-bytes!!";
const POLAR = { POLAR_TOKEN: "polar_oat_test", POLAR_PLUS_PRODUCT: "prod_plus", POLAR_WEBHOOK_SECRET: `whsec_${btoa(KEY)}`, POLAR_API: "https://polar.test" };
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
let notices: { bot: string; notice: HoursNotice | SpaceNotice }[];
/** What the Desk says the account has, and how often it was asked; null for one from before it could say. */
let has: AccountData | null;
let asked: number;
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

const row = () => env.DIRECTORY.prepare("SELECT plan, period_start, period_end, plan_ends_at, payment_due, polar_customer FROM accounts WHERE id = ?").bind(DANA).first();
let seq = 0;
const work = (bot: string, fromMs: number, toMs: number | null, as = ++seq) => book().recordWork({ bot, generation: 1, seq: as, fromMs, toMs });
const session = () => ledger(env as unknown as Env, DANA).createClientSession("phone", `cs2.${DANA}.`);
const at = (now: number) => void clock.mockReturnValue(now);
async function plan(bots: string[] = [], filesBytes = 0): Promise<PlanView> {
  const view = await rpc().plan(await session(), Object.fromEntries(bots.map((bot) => [bot, 1])), filesBytes);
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
  notices = [];
  has = { bots: [], filesBytes: 0 };
  asked = 0;
  await runInDurableObject(book(), async (instance, state) => {
    for (const table of ["awake", "work", "permits", "periods", "spans", "costs", "extra_uses", "space_uses", "notices", "settings"]) state.storage.sql.exec(`DELETE FROM ${table}`);
    await state.storage.deleteAlarm();
    Object.assign((instance as unknown as { env: object }).env, POLAR, {
      NOTICES: {
        hoursBack: async (account: string) => {
          if (deskDown) throw new Error("Desk unavailable");
          hoursBack.push(account);
        },
        hoursNotice: async (_account: string, bot: string, notice: HoursNotice) => {
          if (deskDown) throw new Error("Desk unavailable");
          notices.push({ bot, notice });
        },
        accountData: async () => {
          asked += 1;
          if (!has) throw new TypeError("The RPC receiver does not implement the method \"accountData\".");
          return has;
        },
        spaceNotice: async (_account: string, bot: string, notice: SpaceNotice) => void notices.push({ bot, notice }),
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
    if (url.endsWith("/v1/events/ingest")) return Response.json({ inserted: 1, duplicates: 0 });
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
    expect(await plan()).toMatchObject({ plan: "plus", includedSeconds: 80 * 3600, usedSeconds: 0, running: 10, bots: 15, periodEnd: RENEWS });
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
    expect(await plan()).toMatchObject({ plan: "free", paymentDue: true, usedSeconds: 0, offers: { plus: false, manage: true } });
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
    vi.spyOn(Ledger.prototype, "planChanged").mockRejectedValueOnce(new Error("Ledger unavailable"));
    expect(await subscription("active", BOUGHT)).toBe(500);
    expect(await subscription("active", BOUGHT)).toBe(202);
    expect(await plan()).toMatchObject({ plan: "plus" });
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
    at(BOUGHT + M);
    await runDurableObjectAlarm(book());
    expect(hoursBack).toEqual([DANA]);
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

  it("tells the Desk of a bot refused by the code of before, whose alarm the ledger now sets", async () => {
    await refuse();
    await runInDurableObject(book(), (_, state) => void state.storage.sql.exec("DELETE FROM settings WHERE key = 'resume_at'"));
    await book().recordCosts(BOUGHT - DAY, []);
    await runDurableObjectAlarm(book());
    expect([hoursBack, await alarmAt()]).toEqual([[], RESET]);
    at(RESET);
    await runDurableObjectAlarm(book());
    expect(hoursBack).toEqual([DANA]);
  });

  it("says nothing to a Desk that was never refused", async () => {
    await subscription("active", BOUGHT);
    expect(await alarmAt()).toBeNull();
  });
});

describe("extra hours", () => {
  const allow = async (usd: number) => rpc().setExtraHours(await session(), usd);
  const permit = () => book().permit(DANA, "garden", Date.now());
  /** The garden's bot worked from the day Plus was bought until now, `hours` later. */
  const worked = async (hours: number, from = 0) => {
    at(BOUGHT + hours * H);
    await work("garden", BOUGHT + from * H, BOUGHT + hours * H);
  };
  const settled = (hour: number) => book().recordCosts(BOUGHT + hour * H, []);
  const charged = () => sent.filter(({ url }) => url.endsWith("/v1/events/ingest")).map(({ body }) => body.events);
  const event = (seq: number, hours: number) => ({ name: "extra_compute", external_customer_id: DANA, external_id: `${DANA}:${BOUGHT}:${seq}`, metadata: { hours } });
  const alarm = () => runDurableObjectAlarm(book());

  beforeEach(async () => {
    await subscription("active", BOUGHT);
    await permit();
  });

  it("let bots go on past the plan's up to the limit, and stop them there", async () => {
    await worked(80);
    expect(await permit()).toMatchObject({ ok: false, message: "This month’s 80 compute hours on Plus are used up. Turn on extra hours in Billing to go on now." });
    expect((await plan()).extra).toEqual({ limitUsd: 0, mostUsd: 20, usd: 0, seconds: 0 });
    expect(await allow(10)).toEqual({ ok: true });
    await alarm();
    expect(hoursBack).toEqual([DANA]);
    expect(await permit()).toMatchObject({ ok: true });
    await worked(85, 80);
    expect(await plan()).toMatchObject({ usedSeconds: 85 * 3600, includedSeconds: 80 * 3600, extra: { limitUsd: 10, mostUsd: 20, usd: 1, seconds: 50 * 3600 } });
    await worked(130, 85);
    expect(await permit()).toMatchObject({ ok: false, message: "This month’s 80 compute hours on Plus and $10 of extra hours are used up. Raise your limit in Billing to go on now." });
    await allow(20);
    expect(await permit()).toMatchObject({ ok: true });
  });

  it("take whole amounts of up to $20 a month, and $100 once Plus was renewed", async () => {
    for (const usd of [21, 2.5, -1, Number.NaN]) expect(await allow(usd), String(usd)).toEqual({ error: "Pick a whole amount of up to $20 a month." });
    await subscription("active", RENEWS, { started_at: iso(BOUGHT), current_period_start: iso(RENEWS), current_period_end: iso(RENEWS + 31 * DAY) });
    at(RENEWS);
    expect((await plan()).extra).toMatchObject({ mostUsd: 100 });
    expect(await allow(100)).toEqual({ ok: true });
    expect(await allow(101)).toEqual({ error: "Pick a whole amount of up to $100 a month." });
  });

  it("are for whoever pays for Plus, and wait while a payment is due", async () => {
    await allow(20);
    await subscription("past_due", BOUGHT + 1);
    expect(await allow(5)).toEqual({ error: "Extra hours come with a paid Plus." });
    expect((await plan()).extra).toBeNull();
    await subscription("active", BOUGHT + 2);
    expect((await plan()).extra).toMatchObject({ limitUsd: 20, seconds: 100 * 3600 });
    await subscription("canceled", BOUGHT + 3);
    await switchBeta(env as unknown as Env, true);
    expect(await plan()).toMatchObject({ plan: "plus", extra: null });
    expect(await allow(5)).toEqual({ error: "Extra hours come with a paid Plus." });
  });

  it("stay charged as far as they were used when their owner turns them off", async () => {
    await allow(10);
    await worked(85);
    expect(await allow(0)).toEqual({ ok: true });
    expect((await plan()).extra).toEqual({ limitUsd: 0, mostUsd: 20, usd: 1, seconds: 5 * 3600 });
    expect(await permit()).toMatchObject({ ok: false, message: "This month’s 80 compute hours on Plus and $1 of extra hours are used up. Raise your limit in Billing to go on now." });
    at(RENEWS);
    expect((await plan()).extra).toMatchObject({ limitUsd: 0, usd: 0, seconds: 0 });
  });

  it("are charged once their cost is final, each once, and never past the limit", async () => {
    await allow(1);
    await worked(100);
    for (const hour of [78, 79]) await settled(hour);
    await alarm();
    expect(charged()).toEqual([]);
    for (const hour of [80, 81, 81]) await settled(hour);
    await alarm();
    expect(charged()).toEqual([[event(0, 1), event(1, 1)]]);
    for (const hour of [82, 83, 84, 85, 86]) await settled(hour);
    await alarm();
    expect(charged().slice(1)).toEqual([[event(2, 1), event(3, 1), event(4, 1)]]);
  });

  it("are charged by what the machine cost, to a ten-thousandth of an hour", async () => {
    await allow(20);
    await work("earlier", BOUGHT, BOUGHT + 80 * H);
    await worked(81, 80);
    const minutes = Array.from({ length: 60 }, (_, i) => ({ at: BOUGHT + 80 * H + i * M, cpu: 0.001, memory: 0.0021, disk: 0.0000113, storedBytes: 0 }));
    await book().recordCosts(BOUGHT + 80 * H, [{ bot: "garden", upSince: BOUGHT, minutes }]);
    await alarm();
    expect(charged()).toEqual([[event(0, 1.5556)]]);
  });

  it("are charged again under the same name until Polar took them", async () => {
    await allow(20);
    await worked(81);
    await settled(80);
    polarDown = true;
    await alarm();
    polarDown = false;
    at(BOUGHT + 81 * H + 10 * M - 1);
    await alarm();
    expect(charged()).toHaveLength(1);
    at(BOUGHT + 81 * H + 10 * M);
    await alarm();
    await alarm();
    expect(charged()).toEqual([[event(0, 1)], [event(0, 1)]]);
  });

  it("of a period's last hours are charged to it after it ended", async () => {
    await allow(20);
    const last = (RENEWS - BOUGHT) / H;
    await worked(last, last - 82);
    at(RENEWS + 4 * H);
    await plan();
    await settled(last - 1);
    await settled(last);
    await alarm();
    expect(charged()).toEqual([[event(0, 2)]]);
  });

  it("are announced: once most of the plan's hours are used, and once the first is charged", async () => {
    const look = () => book().watch(DANA, [], [{ bot: "notes", since: BOUGHT }, { bot: "garden", since: BOUGHT }], Date.now());
    const told = { includedHours: 80, resetsAt: RENEWS };
    await worked(63);
    await look();
    await worked(65, 63);
    deskDown = true;
    await look();
    await alarm();
    deskDown = false;
    at(Date.now() + M);
    await alarm();
    await look();
    await alarm();
    expect(notices).toEqual([{ bot: "garden", notice: { kind: "most", ...told, extra: null } }]);
    await allow(20);
    await worked(81, 65);
    await look();
    await look();
    await alarm();
    expect(notices.slice(1)).toEqual([{ bot: "garden", notice: { kind: "extra", ...told, extra: { hourUsd: 0.2, limitUsd: 20 } } }]);
  });

  it("are announced once alone when the plan's hours were used up between two looks, and never where bots stop", async () => {
    await worked(81);
    await book().watch(DANA, [], [{ bot: "garden", since: BOUGHT }], Date.now());
    await alarm();
    expect(notices).toEqual([]);
    await allow(20);
    await book().watch(DANA, [], [{ bot: "garden", since: BOUGHT }], Date.now());
    await alarm();
    expect(notices).toMatchObject([{ notice: { kind: "extra" } }]);
  });
});

describe("space past the plan's", () => {
  /** What the bots' disks took in an hour that just settled. */
  const settled = async (hour: number, disks: Record<string, number>) => {
    at(BOUGHT + (hour + 1) * H + 7 * M);
    await book().recordCosts(BOUGHT + hour * H, Object.entries(disks).map(([bot, gb]) =>
      ({ bot, upSince: null, minutes: [{ at: BOUGHT + hour * H, cpu: 0, memory: 0, disk: 0, storedBytes: gb * GB }] })));
    await runDurableObjectAlarm(book());
  };
  const FROM = BOUGHT + H + 7 * M + 3 * DAY;

  beforeEach(async () => {
    await subscription("active", BOUGHT);
    await book().permit(DANA, "garden", BOUGHT);
    await runInDurableObject(book(), (_, state) => state.storage.sql.exec("DELETE FROM permits"));
    has = { bots: ["garden", "notes"], filesBytes: 5 * GB };
  });

  it("is told once a period, and uses compute time by the hour from three days later", async () => {
    const disks = { garden: 18, notes: 10 };
    await settled(0, disks);
    expect(notices).toEqual([{ bot: "garden", notice: { bytes: 33 * GB, includedBytes: 25 * GB, countsFrom: FROM, gbDaySeconds: 20 } }]);
    expect(await plan(["garden", "notes"], 5 * GB)).toMatchObject({ usedSeconds: 0, space: { bytes: 33 * GB, includedBytes: 25 * GB, countsFrom: FROM, seconds: 0 } });
    for (const hour of [1, 71, 73]) await settled(hour, disks);
    expect((await plan()).space!.seconds).toBe(0);
    for (let hour = 74; hour < 98; hour++) await settled(hour, disks);
    await settled(97, disks);
    const view = await plan(["garden", "notes"], 5 * GB);
    expect(view).toMatchObject({ usedSeconds: 8 * 20, byBot: [], space: { countsFrom: FROM, seconds: 8 * 20 } });
    expect(notices).toHaveLength(1);
  });

  it("goes by what the account has now: a bot it deleted stops counting at once, and the next time starts anew", async () => {
    await settled(0, { garden: 18, notes: 10 });
    await settled(74, { garden: 18, notes: 10 });
    expect((await plan(["garden"], 5 * GB)).space).toMatchObject({ bytes: 23 * GB, countsFrom: null, seconds: 7 });
    has = { bots: ["garden"], filesBytes: 5 * GB };
    await settled(75, { garden: 18, notes: 10 });
    expect((await plan(["garden"])).space).toMatchObject({ bytes: 18 * GB, countsFrom: null, seconds: 7 });
    await settled(76, { garden: 30 });
    expect((await plan(["garden"], 5 * GB)).space).toMatchObject({ bytes: 35 * GB, countsFrom: BOUGHT + 77 * H + 7 * M + 3 * DAY, seconds: 7 });
  });

  it("asks the Desk once a day while there is room, and nothing where the plan sets no limit", async () => {
    for (let hour = 0; hour < 25; hour++) await settled(hour, { garden: 4, notes: 1 });
    expect(asked).toBe(2);
    expect((await plan(["garden", "notes"], 5 * GB)).space).toEqual({ bytes: 10 * GB, includedBytes: 25 * GB, countsFrom: null, seconds: 0 });
    await subscription("canceled", Date.now());
    has = { bots: ["garden"], filesBytes: 90 * GB };
    for (const hour of [50, 51]) await settled(hour, { garden: 40 });
    expect((await plan(["garden"], 90 * GB)).space).toBeNull();
    expect([asked, notices]).toEqual([2, []]);
  });

  it("counts nothing until the Desk can say what the account has, nor starts by an hour read late", async () => {
    has = null;
    for (const hour of [0, 80]) await settled(hour, { garden: 40 });
    has = { bots: ["garden"], filesBytes: 0 };
    at(BOUGHT + 200 * H);
    await book().recordCosts(BOUGHT + 100 * H, [{ bot: "garden", upSince: null, minutes: [{ at: BOUGHT + 100 * H, cpu: 0, memory: 0, disk: 0, storedBytes: 40 * GB }] }]);
    await runDurableObjectAlarm(book());
    expect(notices).toEqual([]);
    expect((await plan()).space!.seconds).toBe(0);
  });

  it("is charged like any use once the plan's hours are used up", async () => {
    await rpc().setExtraHours(await session(), 20);
    has = { bots: ["notes"], filesBytes: 2185 * GB };
    await settled(0, { notes: 0 });
    await work("garden", BOUGHT, BOUGHT + 80 * H);
    for (const hour of [79, 80]) await settled(hour, { notes: 0 });
    expect(sent.filter(({ url }) => url.endsWith("/v1/events/ingest")).map(({ body }) => (body.events as { metadata: { hours: number } }[])[0]!.metadata.hours)).toEqual([0.5, 0.5]);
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
      plan: "plus", name: "Plus", periodEnd: RESET, endsAt: null, paymentDue: false, beta: true, usedSeconds: 0, includedSeconds: 80 * 3600, extra: null,
      running: 10, bots: 15, byBot: [], space: { bytes: 0, includedBytes: 25 * GB, countsFrom: null, seconds: 0 }, offers: { plus: false, manage: false },
    });
    expect(await share()).toBe(10);
    for (const what of ["plus", "manage"] as const) expect(await rpc().billingLink(await session(), "https://app.example.com/", what)).toHaveProperty("error");
    expect(sent).toEqual([]);
    await work("garden", BOUGHT - 80 * H, BOUGHT);
    expect(await book().permit(DANA, "garden", Date.now())).toMatchObject({ ok: false, message: "This month’s 80 compute hours on Plus are used up." });
  });

  it("gives the month that is open the hours Plus has now, while a paid one keeps those it opened with", async () => {
    const openedWith = (hours: number) => runInDurableObject(book(), (_, state) => void state.storage.sql.exec("UPDATE periods SET included_ms = ?", hours * H));
    await beta(true);
    await plan();
    await openedWith(120);
    expect((await plan()).includedSeconds).toBe(80 * 3600);
    await openedWith(120);
    await work("garden", BOUGHT - 80 * H, BOUGHT);
    expect(await book().permit(DANA, "garden", Date.now())).toMatchObject({ ok: false, message: "This month’s 80 compute hours on Plus are used up." });
    await subscription("active", BOUGHT);
    await plan();
    await openedWith(120);
    expect((await plan()).includedSeconds).toBe(120 * 3600);
  });

  it("puts them back on Free the moment it ends, with a whole month of Free however much they used", async () => {
    await beta(true);
    at(BOUGHT + 40 * H);
    await work("garden", BOUGHT, BOUGHT + 40 * H);
    expect(await plan()).toMatchObject({ plan: "plus", usedSeconds: 40 * 3600 });
    await beta(false);
    expect(await plan()).toMatchObject({ plan: "free", name: "Free", beta: false, usedSeconds: 0, includedSeconds: 15 * 3600, running: 3, offers: { plus: true, manage: false } });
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
      expect(await plan()).toMatchObject({ plan: "plus", beta: false, periodEnd: RENEWS, offers: { plus: false, manage: true } });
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
      plan: "free", name: "Free", periodEnd: RESET, endsAt: null, paymentDue: false, beta: false, usedSeconds: 0, includedSeconds: 15 * 3600, extra: null,
      running: 3, bots: null, byBot: [], space: null, offers: { plus: true, manage: false },
    });
    expect(await rpc().billingLink(token, PAGE)).toEqual({ url: "https://polar.test/checkout/ch_1" });
    expect(sent).toEqual([{
      url: "https://polar.test/v1/checkouts/", auth: "Bearer polar_oat_test",
      body: { products: ["prod_plus"], external_customer_id: DANA, customer_email: "dana@example.com", success_url: `${PAGE}?bought=plus`, return_url: PAGE },
    }]);
    expect(await rpc().billingLink(token, PAGE, "manage")).toEqual({ error: "This account has nothing to manage yet." });
    expect(await rpc().billingLink(token, "javascript:alert(1)")).toEqual({ error: "No page to come back to." });
    expect(sent).toHaveLength(1);
  });

  it("on Plus opens the portal rather than a second subscription", async () => {
    await subscription("active", BOUGHT);
    const token = await session();
    expect((await plan()).offers).toEqual({ plus: false, manage: true });
    for (const what of ["plus", "manage"] as const) expect(await rpc().billingLink(token, PAGE, what)).toEqual({ url: "https://polar.test/portal/cs_1" });
    expect(sent.at(-1)!.body).toEqual({ external_customer_id: DANA, return_url: PAGE });
  });

  it("offers nothing until Polar is set up, and says so when it does not answer", async () => {
    const token = await session();
    polarDown = true;
    expect(await rpc().billingLink(token, PAGE)).toEqual({ error: "Polar did not answer. Try again in a minute." });
    Object.assign(env, { POLAR_TOKEN: undefined });
    expect((await plan()).offers).toEqual({ plus: false, manage: false });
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
