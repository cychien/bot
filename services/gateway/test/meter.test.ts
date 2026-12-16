// The awake meter's arithmetic: how much awake time a window may take, the words when none is left, and the minutes
// each closed hour sends Polar.
import { describe, expect, it } from "vitest";
import { PLANS, allowance, closedHours, monthOf, overageUsd, reserve, type MeterState } from "../src/meter";

const H = 3600;
const state = (usedSeconds: number, heldSeconds = 0, capUsd: number | null = null, plan: MeterState["plan"] = "free"): MeterState => ({
  plan, periodStart: 0, periodEnd: 0, usedSeconds, heldSeconds, includedSeconds: PLANS[plan].includedSeconds, overageUsd: 0, capUsd, byBot: [],
});

describe("reserve", () => {
  it("grants a whole window while it fits, then the shorter last one, then refuses in words that say which limit", () => {
    expect(reserve(state(0), PLANS.free, 900)).toEqual({ ok: true, seconds: 900 });
    expect(reserve(state(15 * H - 900), PLANS.free, 900)).toEqual({ ok: true, seconds: 900 });
    expect(reserve(state(15 * H - 300), PLANS.free, 900)).toEqual({ ok: true, seconds: 300 });
    expect(reserve(state(15 * H), PLANS.free, 900)).toEqual({
      ok: false, reason: "plan_limit",
      message: "This month's 15 awake hours on Free are used. Upgrade to Plus for 150 hours a month, or your bots wake again when the month turns.",
    });
  });

  it("counts what running bots hold, their stretch so far with the rest of their permits, as used", () => {
    expect(reserve(state(15 * H - 1800, 900), PLANS.free, 900)).toEqual({ ok: true, seconds: 900 });
    expect(reserve(state(15 * H - 1800, 1800), PLANS.free, 900)).toMatchObject({ ok: false, reason: "plan_limit" });
  });

  it("lets Plus run past its included hours only as far as the cap the owner set", () => {
    expect(allowance(PLANS.plus, null)).toBe(150 * H);
    expect(allowance(PLANS.plus, 3)).toBe(170 * H);
    expect(reserve(state(150 * H, 0, null, "plus"), PLANS.plus, 900)).toEqual({
      ok: false, reason: "monthly_cap",
      message: "This month's 150 awake hours on Plus are used. Set a monthly cap for extra hours, at $0.15 an hour, to keep your bots awake.",
    });
    expect(reserve(state(150 * H, 0, 3, "plus"), PLANS.plus, 900)).toEqual({ ok: true, seconds: 900 });
    expect(reserve(state(170 * H, 0, 3, "plus"), PLANS.plus, 900)).toEqual({
      ok: false, reason: "monthly_cap", message: "This month's use reached the $3 cap you set. Raise the cap to keep your bots awake.",
    });
    expect(overageUsd(PLANS.plus, 170 * H)).toBe(3);
    expect(overageUsd(PLANS.plus, 100 * H)).toBe(0);
  });

  it("never refuses the founder", () => {
    expect(reserve(state(10_000 * H, 0, null, "founder"), PLANS.founder, 900)).toEqual({ ok: true, seconds: 900 });
  });
});

describe("closedHours", () => {
  const at = (h: number, m = 0) => Date.UTC(2026, 11, 17, h, m);
  const hour = (h: number) => Math.floor(at(h) / 3_600_000);

  it("sends each ended hour's whole minutes once, carrying the seconds short of a minute and late stretches into the next", () => {
    const stretches = [{ from: at(9, 50), to: at(10, 20) + 30_000 }];
    expect(closedHours(stretches, null, 0, at(10, 30))).toEqual([{ hour: hour(9), minutes: 10 }]);
    expect(closedHours(stretches, hour(9), 10, at(11, 0))).toEqual([{ hour: hour(10), minutes: 20 }]);
    const late = [...stretches, { from: at(10, 40), to: at(10, 45) }, { from: at(11, 0), to: at(11, 1) + 30_000 }];
    expect(closedHours(late, hour(10), 30, at(12, 5))).toEqual([{ hour: hour(11), minutes: 7 }]);
    expect(closedHours(late, hour(11), 37, at(13, 0))).toEqual([]);
  });

  it("names the calendar month in UTC", () => {
    expect(monthOf(at(9))).toEqual({ start: Date.UTC(2026, 11, 1), end: Date.UTC(2027, 0, 1) });
  });
});
