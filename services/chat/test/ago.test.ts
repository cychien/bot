// The short "how long ago" each bot row in the sidebar shows beside its name.
import { describe, expect, it } from "vitest";
import { ago } from "../web/src/ago";

const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const MIN = 60_000;

describe("ago", () => {
  it("rounds down to the largest whole unit", () => {
    expect(ago(NOW - 59_999, NOW)).toBe("now");
    expect(ago(NOW - MIN, NOW)).toBe("1m");
    expect(ago(NOW - 18 * MIN, NOW)).toBe("18m");
    expect(ago(NOW - 59 * MIN, NOW)).toBe("59m");
    expect(ago(NOW - 2 * 60 * MIN, NOW)).toBe("2h");
    expect(ago(NOW - 24 * 60 * MIN, NOW)).toBe("1d");
    expect(ago(NOW - 3 * 24 * 60 * MIN, NOW)).toBe("3d");
    expect(ago(NOW - 7 * 24 * 60 * MIN, NOW)).toBe("1w");
    expect(ago(NOW - 40 * 24 * 60 * MIN, NOW)).toBe("5w");
    expect(ago(NOW - 400 * 24 * 60 * MIN, NOW)).toBe("1y");
  });

  it("calls a time ahead of this device's clock now", () => {
    expect(ago(NOW + 5 * MIN, NOW)).toBe("now");
  });
});
