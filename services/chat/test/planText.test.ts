// What the Billing page says of an account's compute hours, each line written out by hand.
import { describe, expect, it } from "vitest";
import { GB, type PlanView } from "../../gateway/src/meter";
import { botsLine, extraLine, hours, hoursLine, leftSeconds, onLine, overLine, paceLine, partsLine, size, usedUp } from "../web/src/planText";
import { boughtPlus } from "../web/src/purchase";

const H = 3600;
const DAY = 24 * 3600_000;
const now = new Date(2026, 11, 17, 9).getTime();
const view = (over: Partial<PlanView> = {}): PlanView => ({
  plan: "plus", name: "Plus", periodEnd: now + 15 * DAY, endsAt: null, paymentDue: false, beta: false, usedSeconds: 48 * H + 20 * 60, includedSeconds: 80 * H, extra: null,
  running: 10, bots: 15, byBot: [], space: null, offers: { plus: false, manage: true }, ...over,
});

describe("extra hours", () => {
  it("say their price and limit before the first, and then what they cost so far", () => {
    const line = (limitUsd: number, usd: number) => extraLine({ limitUsd, mostUsd: 20, usd, seconds: 0 });
    expect(line(0, 0)).toBe("Off. Your bots pause once the hours of your plan are used up.");
    expect(line(10, 0)).toBe("On. Once the hours of your plan are used up, each one more costs $0.20, up to $10 a month.");
    expect(line(10, 1.25)).toBe("$1.25 of $10 used this month. You pay it with your next bill.");
    expect(line(0, 3)).toBe("Off. $3 used this month. You pay it with your next bill.");
  });
});

describe("the hours", () => {
  it("are told to the minute, what is used and what is left adding up", () => {
    expect([0, 59, 60, 48 * H + 20 * 60 + 59, 120 * H].map(hours)).toEqual(["0h", "0h", "1m", "48h 20m", "120h"]);
    expect(hours(leftSeconds(view({ usedSeconds: 48 * H + 20 * 60 + 59 })))).toBe("31h 40m");
  });

  it("say what is left, when they reset, and whether they last at the recent pace", () => {
    expect(hoursLine(view(), now)).toBe("31h 40m left. Resets in 15 days, on Jan 1.");
    expect(paceLine(view({ forecast: { runsOutAt: null } }))).toBe("At the pace of the last 7 days, your hours last until then.");
    expect(paceLine(view({ forecast: { runsOutAt: now + 6 * DAY } }))).toBe("At the pace of the last 7 days, your hours run out around Dec 23.");
    expect(paceLine(view())).toBeNull();
  });

  it("count down in hours on the last day", () => {
    const line = (left: number) => hoursLine(view({ periodEnd: now + left }), now).split(". ")[1];
    expect([36, 35, 1, 0.5].map((h) => line(h * 3600_000))).toEqual(["Resets in 2 days, on Dec 18.", "Resets in 35 hours, on Dec 18.", "Resets in 1 hour, on Dec 17.", "Resets within the hour, on Dec 17."]);
  });

  it("say that bots are paused once they are used", () => {
    const spent = view({ usedSeconds: 80 * H + 5, forecast: { runsOutAt: now } });
    expect([usedUp(spent), hoursLine(spent, now), paceLine(spent)]).toEqual([true, "All used, so your bots are paused and their work is saved. Resets in 15 days, on Jan 1.", null]);
  });

  it("say that bots go on while extra hours last, and are paused once those are used too", () => {
    const extra = { limitUsd: 10, mostUsd: 20, usd: 1, seconds: 50 * H };
    const on = view({ usedSeconds: 85 * H, extra, forecast: { runsOutAt: now } });
    expect([usedUp(on), hoursLine(on, now), paceLine(on)]).toEqual([false, "All used, so your bots go on with extra hours. Resets in 15 days, on Jan 1.", null]);
    expect(hoursLine(view({ extra }), now)).toBe("31h 40m left. Resets in 15 days, on Jan 1.");
    expect(usedUp(view({ usedSeconds: 130 * H, extra }))).toBe(true);
  });

  it("name the day a cancelled plan ends", () => {
    expect(hoursLine(view({ endsAt: now + 15 * DAY }), now)).toBe("31h 40m left. Plus ends in 15 days, on Jan 1.");
  });
});

describe("the space", () => {
  it("is told in as few digits as say something", () => {
    expect([0, 0.02, 0.3, 1, 6.24, 9.97, 25, 31.4].map((gb) => size(gb * GB))).toEqual(["0 GB", "under 0.1 GB", "0.3 GB", "1 GB", "6.2 GB", "10 GB", "25 GB", "31 GB"]);
  });

  it("past the plan's says how much time it uses, and from when", () => {
    const line = (gb: number, countsFrom: number | null) => overLine({ bytes: gb * GB, includedBytes: 25 * GB, countsFrom, seconds: 0 }, now);
    expect(line(25, null)).toBeNull();
    expect(line(31.4, now + 3 * DAY)).toBe("You store 6.4 GB more than your plan includes. From Dec 20, it uses 2m of compute time a day. Nothing is deleted.");
    expect(line(26, now)).toBe("You store 1 GB more than your plan includes, which uses 20s of compute time a day. Nothing is deleted.");
  });
});

describe("the bots", () => {
  it("are as many as the plan allows", () => {
    expect([[15, 10], [null, 3], [null, null]].map(([bots, running]) => botsLine({ bots: bots!, running: running! }))).toEqual(["Up to 15 bots, 10 running at once", "Unlimited bots, 3 running at once", "Unlimited bots"]);
  });

  it("show how long each was on and what an hour of that took", () => {
    const use = (onMinutes: number, speed: number, cloudMinutes = 0) => onLine({ seconds: onMinutes * 60 * speed + cloudMinutes * 60, onSeconds: onMinutes * 60, cloudSeconds: cloudMinutes * 60 });
    expect(use(190, 0.9)).toBe("On for 3h 10m at 0.9x.");
    expect(use(60, 0.04)).toBe("On for 1h at under 0.1x.");
    expect(use(60, 2, 90)).toBe("On for 1h at 2.0x, and 1h 30m in the cloud.");
    expect(use(0, 1, 90)).toBe("1h 30m in the cloud.");
    expect(use(0.5, 1)).toBe("On for less than a minute.");
  });

  it("show what that went to, the most first", () => {
    expect(partsLine({ parts: { cpu: 0.204, memory: 0.71, disk: 0.086 } })).toBe("Memory 71%, processor 20%, disk 9%.");
    expect(partsLine({ parts: { cpu: 0.8, memory: 0.19, disk: 0.01 } })).toBe("Processor 80%, memory 19%, disk 1%.");
    expect(partsLine({ parts: null })).toBeNull();
  });
});

describe("a purchase", () => {
  it("is known from where Polar sends its buyer back to", () => {
    expect(["?bought=plus", "", "?bought=manage", "?checkout=chk_1"].map(boughtPlus)).toEqual([true, false, false, false]);
  });
});
