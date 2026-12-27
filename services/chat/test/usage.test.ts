import { describe, expect, it } from "vitest";
import type { AutomationBody } from "../src/automations";
import { expectedUsage } from "../src/usage";

const every5 = "*/5 * * * *";
const usage = (cron: string, extra: Partial<AutomationBody> = {}, tookMs?: number) => expectedUsage({ trigger: { on: "schedule", cron, timezone: "UTC" }, prompt: "Look", ...extra }, tookMs);

describe("what a schedule is expected to use", () => {
  it("counts a check by where it runs", () => {
    expect(usage(every5, { check: "() => null" })).toBe("Its check runs about 8,760 times a month and uses about 2.9 compute hours. Runs it starts add to that.");
    expect(usage(every5, { check: "() => null", prompt: "" })).toBe("Its check runs about 8,760 times a month and uses about 2.9 compute hours.");
    expect(usage(every5, { check: "#!/bin/sh\nls", prompt: "" })).toBe("Its check runs about 8,760 times a month and keeps the computer on for about 12 hours.");
  });

  it("counts a run as long as the last ones, or as a minute before there are any", () => {
    expect(usage("7 * * * *")).toBe("It runs about 730 times a month. At one minute a run that keeps the computer on for about 13 hours.");
    expect(usage("7 * * * *", {}, 20_000)).toBe("It runs about 730 times a month. At the length of its last runs that keeps the computer on for about 5.1 hours.");
    expect(usage("0 9 * * *", {}, 115_000)).toBe("It runs about 30 times a month. At the length of its last runs that keeps the computer on for about 1 hour.");
  });

  it("goes by the days it runs on", () => {
    expect(usage("*/10 9-17 * * 1-5")).toContain("It runs about 1,175 times a month.");
    expect(usage("*/10 * 1,15 * *")).toContain("It runs about 288 times a month.");
    expect(usage("*/10 * 1 * mon")).toContain("It runs about 756 times a month.");
    expect(usage("*/10 * 1 1 mon")).toContain("It runs about 60 times a month.");
  });

  it("says nothing of one that uses little, runs on no schedule, or has none that can be read", () => {
    expect(usage("0 9 * * *")).toBeNull();
    expect(usage("0 * * * *", { check: "() => null" })).toBeNull();
    expect(usage("0 9 * * *", { check: "() => null" })).toBeNull();
    expect(usage("every hour")).toBeNull();
    expect(expectedUsage({ trigger: { on: "once", at: "2026-12-24T15:00", timezone: "UTC" }, prompt: "Look" })).toBeNull();
  });
});
