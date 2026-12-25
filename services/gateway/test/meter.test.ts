// The meter's arithmetic: which period a moment counts in, how much time a permit takes, what a refusal says, and what
// the Billing page shows.
import { describe, expect, it } from "vitest";
import {
  type Meter, type MeterState, PLANS, type PlanId, type PlanTerms,
  addOnLeftMs, creditFor, fits, forecast, leftMs, monthOf, periodAt, planView, refusal, windowMs,
} from "../src/meter";

const M = 60_000;
const H = 60 * M;
const DAY = 24 * H;
const december = { start: Date.UTC(2026, 11, 1), end: Date.UTC(2027, 0, 1) };
const sub = { start: Date.UTC(2026, 11, 10, 8), end: Date.UTC(2027, 0, 10, 8) };
const plus = (over: Partial<PlanTerms> = {}): PlanTerms => ({ plan: "plus", period: sub, endsAt: null, ...over });

function meter(plan: PlanId, over: Partial<Omit<Meter, "period">> = {}): Meter {
  const included = PLANS[plan].includedSeconds;
  return { period: { plan, ...december, includedMs: included === null ? null : included * 1000 }, usedMs: 0, runningMs: 0, promisedMs: 0, creditMs: 0, drawnMs: 0, ...over };
}

describe("the plans", () => {
  it("are what the pricing says", () => {
    expect(PLANS.free).toMatchObject({ includedSeconds: 15 * 3600, running: 3 });
    expect(PLANS.plus).toMatchObject({ includedSeconds: 120 * 3600, running: 10 });
    expect(PLANS.founder).toMatchObject({ includedSeconds: null, running: null });
  });
});

describe("periodAt", () => {
  it("counts Plus in its subscription's period, and every other plan in the calendar month in UTC", () => {
    const now = Date.UTC(2026, 11, 20);
    expect(monthOf(now)).toEqual(december);
    expect(periodAt(plus(), now)).toEqual({ plan: "plus", ...sub, includedMs: 120 * H });
    expect(periodAt(plus({ period: null }), now)).toEqual({ plan: "plus", ...december, includedMs: 120 * H });
    expect(periodAt({ plan: "free", period: sub, endsAt: null }, now)).toEqual({ plan: "free", ...december, includedMs: 15 * H });
    expect(periodAt({ plan: "founder", period: null, endsAt: null }, now)).toEqual({ plan: "founder", ...december, includedMs: null });
    expect(periodAt(null, now)).toEqual({ plan: "free", ...december, includedMs: 15 * H });
  });

  it("carries Plus into its next period while the webhook for the renewal is late, for three days", () => {
    const next = { start: sub.end, end: sub.end + (sub.end - sub.start) };
    expect(periodAt(plus(), sub.end - 1)).toMatchObject({ plan: "plus", ...sub });
    expect(periodAt(plus(), sub.end)).toEqual({ plan: "plus", ...next, includedMs: 120 * H });
    expect(periodAt(plus(), sub.end + 3 * DAY - 1)).toMatchObject({ plan: "plus", ...next });
    expect(periodAt(plus(), sub.end + 3 * DAY)).toMatchObject({ plan: "free", ...monthOf(sub.end) });
  });

  it("stops a cancelled Plus at its end, with no days of grace", () => {
    expect(periodAt(plus({ endsAt: sub.end }), sub.end - 1).plan).toBe("plus");
    expect(periodAt(plus({ endsAt: sub.end }), sub.end)).toEqual({ plan: "free", ...monthOf(sub.end), includedMs: 15 * H });
  });
});

describe("what is left", () => {
  it("is the period's own time, then the add-on time, less what running bots worked and still hold", () => {
    expect(leftMs(meter("free"))).toBe(15 * H);
    expect(leftMs(meter("free", { usedMs: 14 * H, runningMs: 20 * M, promisedMs: 10 * M }))).toBe(30 * M);
    expect(leftMs(meter("plus", { usedMs: 130 * H, creditMs: 60 * H }))).toBe(50 * H);
    expect(leftMs(meter("plus", { usedMs: 130 * H }))).toBe(0);
    expect(leftMs(meter("founder", { usedMs: 10_000 * H }))).toBe(Infinity);
  });

  it("is room for a short run while the account has not used it, whatever its bots still hold", () => {
    const left = (over: Partial<Meter>) => fits(meter("free", { usedMs: 14 * H, runningMs: 59 * M, promisedMs: M, ...over }), M);
    expect([left({}), left({ runningMs: 59 * M + 1 }), left({ runningMs: 60 * M, creditMs: M })]).toEqual([true, false, true]);
    expect(fits(meter("founder", { usedMs: 10_000 * H }), M)).toBe(true);
  });

  it("draws on add-on time only past the period's own, and carries the rest over", () => {
    expect(addOnLeftMs(meter("plus", { usedMs: 100 * H, creditMs: 60 * H }))).toBe(60 * H);
    expect(addOnLeftMs(meter("plus", { usedMs: 130 * H, runningMs: 10 * H, creditMs: 60 * H }))).toBe(40 * H);
    expect(addOnLeftMs(meter("plus", { usedMs: 5 * H, creditMs: 60 * H, drawnMs: 20 * H }))).toBe(40 * H);
    expect(addOnLeftMs(meter("founder", { usedMs: 500 * H, creditMs: 60 * H }))).toBe(60 * H);
  });

  it("credits a new order whole even after work ran past every hour paid for, and takes back no more than is left", () => {
    const after = (m: Meter, moved: number) => addOnLeftMs({ ...m, creditMs: m.creditMs + creditFor(m, moved) });
    expect(after(meter("plus"), 60 * H)).toBe(60 * H);
    expect(after(meter("plus", { usedMs: 121 * H }), 60 * H)).toBe(60 * H);
    expect(after(meter("plus", { usedMs: 185 * H, creditMs: 60 * H }), 60 * H)).toBe(60 * H);
    expect(after(meter("plus", { usedMs: 140 * H, creditMs: 60 * H }), 60 * H)).toBe(100 * H);
    expect(after(meter("plus", { usedMs: 140 * H, creditMs: 60 * H }), -60 * H)).toBe(0);
    expect(after(meter("plus", { creditMs: 60 * H, drawnMs: 20 * H }), -30 * H)).toBe(10 * H);
  });
});

describe("a permit's window", () => {
  it("is fifteen minutes, then half of what is left, then the rest of it", () => {
    expect([15 * H, 30 * M, 20 * M, 4 * M, 3 * M, 90_000, 1_000].map(windowMs)).toEqual([15 * M, 15 * M, 10 * M, 2 * M, 2 * M, 90_000, 1_000]);
  });
});

describe("a refusal", () => {
  it("says what is used up and what can be bought now, if anything", () => {
    const sold = { plus: true, hours: true };
    const free = meter("free", { usedMs: 15 * H });
    expect(refusal(free, sold)).toEqual({ reason: "plan_limit", message: "This month’s 15 compute hours on Free are used up. Upgrade to Plus to go on now.", resetsAt: december.end });
    expect(refusal(free, { plus: false, hours: false }).message).toBe("This month’s 15 compute hours on Free are used up.");
    expect(refusal(meter("plus", { usedMs: 120 * H }), sold).message).toBe("This month’s 120 compute hours on Plus are used up. Add 60 hours to go on now.");
    expect(refusal(meter("plus", { usedMs: 180 * H, creditMs: 60 * H }), sold).message).toBe("This month’s 120 compute hours on Plus and your add-on hours are used up. Add 60 hours to go on now.");
  });
});

describe("the forecast", () => {
  const now = Date.UTC(2026, 11, 17);
  const hours = (n: number) => n * 3600;

  it("goes by the last seven days, counting the days without use", () => {
    expect(forecast(hours(71 + 40 / 60), hours(21), now + 15 * DAY, now)).toEqual({ runsOutAt: null });
    expect(forecast(hours(10), hours(35), now + 15 * DAY, now)).toEqual({ runsOutAt: now + 2 * DAY });
    expect(forecast(hours(10), 0, now + 15 * DAY, now)).toEqual({ runsOutAt: null });
    expect(forecast(0, 0, now + 15 * DAY, now)).toEqual({ runsOutAt: null });
  });
});

describe("the Billing page's view", () => {
  const H_S = 3600;
  const now = Date.UTC(2026, 11, 17);
  const state = (over: Partial<MeterState> = {}): MeterState => ({
    plan: "plus", periodStart: now - 15 * DAY, periodEnd: now + 15 * DAY, includedSeconds: 120 * H_S, usedSeconds: 48 * H_S, runningSeconds: 20 * 60, heldSeconds: 0,
    addOnSeconds: 0, recentSeconds: 14 * H_S, credited: [], byBot: [{ bot: "garden", seconds: 48 * H_S + 20 * 60 }], ...over,
  });
  const account = { endsAt: null, paymentDue: false, beta: false };
  const offers = { plus: false, hours: true, manage: true };

  it("shows 48h 20m of 120h used with 15 days to go, enough at this week's pace", () => {
    expect(planView(state(), account, offers, now)).toEqual({
      plan: "plus", name: "Plus", periodEnd: now + 15 * DAY, endsAt: null, paymentDue: false, beta: false, usedSeconds: 48 * H_S + 20 * 60, includedSeconds: 120 * H_S, addOnSeconds: 0,
      forecast: { runsOutAt: null }, running: 10, byBot: [{ bot: "garden", seconds: 48 * H_S + 20 * 60 }], credited: [], offers,
    });
  });

  it("guesses nothing without a week of use, and nothing on an unmetered plan", () => {
    expect(planView(state({ recentSeconds: null }), account, offers, now)).not.toHaveProperty("forecast");
    expect(planView(state({ plan: "founder", includedSeconds: null }), account, offers, now)).not.toHaveProperty("forecast");
  });

  it("names a cancelled Plus's last day only while it runs", () => {
    expect(planView(state(), { ...account, endsAt: 5 }, offers, now).endsAt).toBe(5);
    expect(planView(state({ plan: "free" }), { ...account, endsAt: 5 }, offers, now).endsAt).toBeNull();
  });

  it("shows the last second as used, as no bot gets it, and the use past it as it is", () => {
    const used = (usedSeconds: number, runningSeconds = 0) => planView(state({ usedSeconds, runningSeconds }), account, offers, now).usedSeconds;
    expect(used(120 * 3600 - 2)).toBe(120 * 3600 - 2);
    expect(used(120 * 3600 - 2, 1)).toBe(120 * 3600);
    expect(used(120 * 3600 + 30)).toBe(120 * 3600 + 30);
  });
});
