// What the Billing page says of an account's compute hours, each line written out by hand.
import { describe, expect, it } from "vitest";
import type { PlanView } from "../../gateway/src/meter";
import { hours, hoursLine, leftSeconds, paceLine, usedUp } from "../web/src/planText";
import { counted, purchaseIn } from "../web/src/purchase";

const H = 3600;
const DAY = 24 * 3600_000;
const now = new Date(2026, 11, 17, 9).getTime();
const view = (over: Partial<PlanView> = {}): PlanView => ({
  plan: "plus", name: "Plus", periodEnd: now + 15 * DAY, endsAt: null, paymentDue: false, beta: false, usedSeconds: 48 * H + 20 * 60, includedSeconds: 120 * H, addOnSeconds: 0,
  running: 10, byBot: [], credited: [], offers: { plus: false, hours: true, manage: true }, ...over,
});

describe("the hours", () => {
  it("are told to the minute, what is used and what is left adding up", () => {
    expect([0, 59, 60, 48 * H + 20 * 60 + 59, 120 * H].map(hours)).toEqual(["0h", "0h", "1m", "48h 20m", "120h"]);
    expect(hours(leftSeconds(view({ usedSeconds: 48 * H + 20 * 60 + 59 })))).toBe("71h 40m");
  });

  it("say what is left, when they reset, and whether they last at the recent pace", () => {
    expect(hoursLine(view(), now)).toBe("71h 40m left. Resets in 15 days, on Jan 1.");
    expect(paceLine(view({ forecast: { runsOutAt: null } }))).toBe("At the pace of the last 7 days, your hours last until then.");
    expect(paceLine(view({ forecast: { runsOutAt: now + 6 * DAY } }))).toBe("At the pace of the last 7 days, your hours run out around Dec 23.");
    expect(paceLine(view())).toBeNull();
  });

  it("count down in hours on the last day", () => {
    const line = (left: number) => hoursLine(view({ periodEnd: now + left }), now).split(". ")[1];
    expect([36, 35, 1, 0.5].map((h) => line(h * 3600_000))).toEqual(["Resets in 2 days, on Dec 18.", "Resets in 35 hours, on Dec 18.", "Resets in 1 hour, on Dec 17.", "Resets within the hour, on Dec 17."]);
  });

  it("say that bots are paused only once the add-on hours are used too", () => {
    const spent = view({ usedSeconds: 120 * H, forecast: { runsOutAt: now } });
    expect([usedUp(spent), hoursLine(spent, now), paceLine(spent)]).toEqual([true, "All used, so your bots are paused and their work is saved. Resets in 15 days, on Jan 1.", null]);
    const added = view({ usedSeconds: 140 * H, addOnSeconds: 40 * H });
    expect([usedUp(added), hoursLine(added, now)]).toEqual([false, "All used, so your add-on hours count now. Resets in 15 days, on Jan 1."]);
  });

  it("name the day a cancelled plan ends", () => {
    expect(hoursLine(view({ endsAt: now + 15 * DAY }), now)).toBe("71h 40m left. Plus ends in 15 days, on Jan 1.");
  });
});

describe("a purchase", () => {
  it("is read from where Polar sends its buyer back to", () => {
    expect(purchaseIn("?bought=hours&checkout=chk_1")).toEqual({ what: "hours", checkout: "chk_1" });
    expect(purchaseIn("?bought=plus")).toEqual({ what: "plus", checkout: null });
    for (const search of ["", "?bought=manage", "?checkout=chk_1"]) expect(purchaseIn(search)).toBeNull();
  });

  it("counts once the plan or its own hours arrived", () => {
    expect(counted(view(), { what: "plus", checkout: "chk_1" })).toBe(true);
    expect(counted(view({ plan: "free" }), { what: "plus", checkout: "chk_1" })).toBe(false);
    expect(counted(view({ credited: ["chk_0"] }), { what: "hours", checkout: "chk_1" })).toBe(false);
    expect(counted(view({ credited: ["chk_1", "chk_0"] }), { what: "hours", checkout: "chk_1" })).toBe(true);
  });
});
