// The meter's arithmetic: which period a moment counts in, how much time a permit takes, what a refusal says, and what
// the Billing page shows.
import { describe, expect, it } from "vitest";
import {
  GB, type Meter, type MeterState, PLANS, type PlanId, type PlanTerms,
  fits, forecast, leftMs, monthOf, paidOf, periodAt, planView, refusal, windowMs,
} from "../src/meter";

const M = 60_000;
const H = 60 * M;
const DAY = 24 * H;
const december = { start: Date.UTC(2026, 11, 1), end: Date.UTC(2027, 0, 1) };
const sub = { start: Date.UTC(2026, 11, 10, 8), end: Date.UTC(2027, 0, 10, 8) };
const plus = (over: Partial<PlanTerms> = {}): PlanTerms => ({ plan: "plus", period: sub, endsAt: null, beta: false, extraMostUsd: 20, ...over });

function meter(plan: PlanId, over: Partial<Omit<Meter, "period">> = {}): Meter {
  const included = PLANS[plan].includedSeconds;
  return { period: { plan, ...december, includedMs: included === null ? null : included * 1000 }, extraMs: 0, usedMs: 0, runningMs: 0, promisedMs: 0, ...over };
}

describe("the plans", () => {
  it("are what the pricing says", () => {
    expect(PLANS.free).toMatchObject({ includedSeconds: 15 * 3600, running: 3, bots: null });
    expect(PLANS.plus).toMatchObject({ includedSeconds: 80 * 3600, running: 10, bots: 15 });
    expect(PLANS.founder).toMatchObject({ includedSeconds: null, running: null, bots: null });
  });
});

describe("periodAt", () => {
  it("counts Plus in its subscription's period, and every other plan in the calendar month in UTC", () => {
    const now = Date.UTC(2026, 11, 20);
    expect(monthOf(now)).toEqual(december);
    expect(periodAt(plus(), now)).toEqual({ plan: "plus", ...sub, includedMs: 80 * H });
    expect(periodAt(plus({ period: null }), now)).toEqual({ plan: "plus", ...december, includedMs: 80 * H });
    expect(periodAt(plus({ plan: "free" }), now)).toEqual({ plan: "free", ...december, includedMs: 15 * H });
    expect(periodAt(plus({ plan: "founder", period: null }), now)).toEqual({ plan: "founder", ...december, includedMs: null });
    expect(periodAt(null, now)).toEqual({ plan: "free", ...december, includedMs: 15 * H });
  });

  it("carries Plus into its next period while the webhook for the renewal is late, for three days", () => {
    const next = { start: sub.end, end: sub.end + (sub.end - sub.start) };
    expect(periodAt(plus(), sub.end - 1)).toMatchObject({ plan: "plus", ...sub });
    expect(periodAt(plus(), sub.end)).toEqual({ plan: "plus", ...next, includedMs: 80 * H });
    expect(periodAt(plus(), sub.end + 3 * DAY - 1)).toMatchObject({ plan: "plus", ...next });
    expect(periodAt(plus(), sub.end + 3 * DAY)).toMatchObject({ plan: "free", ...monthOf(sub.end) });
  });

  it("stops a cancelled Plus at its end, with no days of grace", () => {
    expect(periodAt(plus({ endsAt: sub.end }), sub.end - 1).plan).toBe("plus");
    expect(periodAt(plus({ endsAt: sub.end }), sub.end)).toEqual({ plan: "free", ...monthOf(sub.end), includedMs: 15 * H });
  });
});

describe("what is left", () => {
  it("is the period's time less what its bots used and still hold", () => {
    expect(leftMs(meter("free"))).toBe(15 * H);
    expect(leftMs(meter("free", { usedMs: 14 * H, runningMs: 20 * M, promisedMs: 10 * M }))).toBe(30 * M);
    expect(leftMs(meter("plus", { usedMs: 81 * H }))).toBe(0);
    expect(leftMs(meter("plus", { usedMs: 81 * H, extraMs: 50 * H }))).toBe(49 * H);
    expect(leftMs(meter("founder", { usedMs: 10_000 * H }))).toBe(Infinity);
  });

  it("is room for a short run while the account has not used it, whatever its bots still hold", () => {
    const left = (over: Partial<Meter>) => fits(meter("free", { usedMs: 14 * H, runningMs: 59 * M, promisedMs: M, ...over }), M);
    expect([left({}), left({ runningMs: 59 * M + 1 })]).toEqual([true, false]);
    expect(fits(meter("founder", { usedMs: 10_000 * H }), M)).toBe(true);
  });

});

describe("the part of a minute that an account pays for", () => {
  const span = (from: number, to: number) => ({ start: sub.start + from * 1000, end: sub.start + to * 1000 });
  const paid = (...spans: Parameters<typeof paidOf>[1][]) => paidOf(sub.start, spans[0]!, spans[1]!);

  it("is the time that counts, of the time the machine was up", () => {
    expect(paid([span(-30, 90)], [span(-30, 90)])).toEqual({ ms: M, share: 1 });
    expect(paid([span(30, 60)], [span(20, 90)])).toEqual({ ms: 30_000, share: 0.75 });
    expect(paid([span(0, 10), span(20, 30)], [span(0, 40)])).toEqual({ ms: 20_000, share: 0.5 });
  });

  it("is nothing while the machine sleeps or runs for Bucky, and never more than the whole", () => {
    expect(paid([], [])).toEqual({ ms: 0, share: 0 });
    expect(paid([], [span(0, 60)])).toEqual({ ms: 0, share: 0 });
    expect(paid([span(60, 120)], [span(0, 120)])).toEqual({ ms: 0, share: 0 });
    expect(paid([span(0, 60)], [span(10, 40)])).toEqual({ ms: M, share: 1 });
  });
});

describe("a permit's window", () => {
  it("is fifteen minutes, then half of what is left, then the rest of it", () => {
    expect([15 * H, 30 * M, 20 * M, 4 * M, 3 * M, 90_000, 1_000].map(windowMs)).toEqual([15 * M, 15 * M, 10 * M, 2 * M, 2 * M, 90_000, 1_000]);
  });
});

describe("a refusal", () => {
  it("says what is used up and what can be bought now, if anything", () => {
    const free = meter("free", { usedMs: 15 * H });
    expect(refusal(free, { plus: true, extraMostUsd: 0 })).toEqual({
      reason: "plan_limit", message: "This month’s 15 compute hours on Free are used up. Upgrade to Plus to go on now.", resetsAt: december.end,
    });
    expect(refusal(free, { plus: false, extraMostUsd: 0 }).message).toBe("This month’s 15 compute hours on Free are used up.");
    expect(refusal(meter("plus", { usedMs: 80 * H }), { plus: false, extraMostUsd: 0 }).message).toBe("This month’s 80 compute hours on Plus are used up.");
  });

  it("says what extra hours cost so far, and how to get more while the account may have them", () => {
    const said = (extraMs: number, extraMostUsd = 20) => refusal(meter("plus", { usedMs: 80 * H + extraMs, extraMs }), { plus: false, extraMostUsd }).message;
    expect(said(0)).toBe("This month’s 80 compute hours on Plus are used up. Turn on extra hours in Billing to go on now.");
    expect(said(50 * H)).toBe("This month’s 80 compute hours on Plus and $10 of extra hours are used up. Raise your limit in Billing to go on now.");
    expect(said(6 * H + 15 * M)).toBe("This month’s 80 compute hours on Plus and $1.25 of extra hours are used up. Raise your limit in Billing to go on now.");
    expect(said(100 * H)).toBe("This month’s 80 compute hours on Plus and $20 of extra hours are used up.");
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
    plan: "plus", periodStart: now - 15 * DAY, periodEnd: now + 15 * DAY, includedSeconds: 80 * H_S, extraSeconds: 0, extraLimitUsd: 0, usedSeconds: 48 * H_S, runningSeconds: 20 * 60, heldSeconds: 0,
    recentSeconds: 14 * H_S, byBot: [garden], space, ...over,
  });
  const garden = { bot: "garden", seconds: 48 * H_S + 20 * 60, onSeconds: 50 * H_S, cloudSeconds: 0, parts: { cpu: 0.2, memory: 0.7, disk: 0.1 } };
  const space = { bytes: 6 * GB, includedBytes: 25 * GB, countsFrom: null, seconds: 0 };
  const account = { endsAt: null, paymentDue: false, beta: false, extraMostUsd: 0 };
  const offers = { plus: false, manage: true };

  it("shows 48h 20m of 80h used with 15 days to go, enough at this week's pace", () => {
    expect(planView(state(), account, offers, now)).toEqual({
      plan: "plus", name: "Plus", periodEnd: now + 15 * DAY, endsAt: null, paymentDue: false, beta: false, usedSeconds: 48 * H_S + 20 * 60, includedSeconds: 80 * H_S, extra: null,
      forecast: { runsOutAt: null }, running: 10, bots: 15, byBot: [garden], space, offers,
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
    expect(used(80 * 3600 - 2)).toBe(80 * 3600 - 2);
    expect(used(80 * 3600 - 2, 1)).toBe(80 * 3600);
    expect(used(80 * 3600 + 30)).toBe(80 * 3600 + 30);
  });

  it("shows what extra hours cost so far, up to their limit, once the account may have them", () => {
    const extra = (over: Partial<MeterState>, extraMostUsd = 20) => planView(state({ runningSeconds: 0, ...over }), { ...account, extraMostUsd }, offers, now).extra;
    expect(extra({})).toEqual({ limitUsd: 0, mostUsd: 20, usd: 0, seconds: 0 });
    expect(extra({ usedSeconds: 86.25 * H_S, extraSeconds: 50 * H_S, extraLimitUsd: 10 })).toEqual({ limitUsd: 10, mostUsd: 20, usd: 1.25, seconds: 50 * H_S });
    expect(extra({ usedSeconds: 140 * H_S, extraSeconds: 50 * H_S, extraLimitUsd: 10 })).toMatchObject({ usd: 10 });
    expect(extra({ usedSeconds: 85 * H_S, extraSeconds: 5 * H_S }, 0)).toMatchObject({ limitUsd: 0, mostUsd: 0, usd: 1 });
    expect(extra({ plan: "founder", includedSeconds: null })).toBeNull();
  });
});
