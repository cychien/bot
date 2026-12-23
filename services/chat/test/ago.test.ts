// The short "how long ago" each bot row in the sidebar shows beside its name, and when a one-time routine comes.
import { describe, expect, it } from "vitest";
import { ago, comes } from "../web/src/ago";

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

describe("comes", () => {
  it("names today and tomorrow, then the day, with its year only when it is another", () => {
    const NOW = new Date(2026, 11, 18, 21, 47).getTime();
    expect(comes(new Date(2026, 11, 18, 21, 57).getTime(), NOW)).toBe("Today at 21:57");
    expect(comes(new Date(2026, 11, 19, 0, 0).getTime(), NOW)).toBe("Tomorrow at 00:00");
    expect(comes(new Date(2026, 11, 31, 9, 5).getTime(), NOW)).toBe("Thu, Dec 31 at 09:05");
    expect(comes(new Date(2027, 0, 4, 9, 0).getTime(), NOW)).toBe("Mon, Jan 4, 2027 at 09:00");
  });
});
