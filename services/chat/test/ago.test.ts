// How the client says times: how long ago in short, and a moment on this device's own clock.
import { describe, expect, it } from "vitest";
import { ago, moment, momentWithin, shortMoment } from "../web/src/ago";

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

describe("a moment", () => {
  const NOW = new Date(2026, 11, 18, 21, 47).getTime();
  const at = (year: number, month: number, day: number, hour: number, minute: number) => new Date(year, month - 1, day, hour, minute).getTime();

  it("names the days around today, then the date, with its year only when it is another", () => {
    expect(moment(at(2026, 12, 18, 21, 57), NOW)).toBe("Today at 21:57");
    expect(moment(at(2026, 12, 19, 0, 0), NOW)).toBe("Tomorrow at 00:00");
    expect(moment(at(2026, 12, 17, 23, 59), NOW)).toBe("Yesterday at 23:59");
    expect(moment(at(2026, 12, 31, 9, 5), NOW)).toBe("Thu, Dec 31 at 09:05");
    expect(moment(at(2027, 1, 4, 9, 0), NOW)).toBe("Mon, Jan 4, 2027 at 09:00");
  });

  it("starts small in the middle of a sentence, but for the name of a day or month", () => {
    expect(momentWithin(at(2026, 12, 18, 21, 57), NOW)).toBe("today at 21:57");
    expect(momentWithin(at(2026, 12, 19, 0, 0), NOW)).toBe("tomorrow at 00:00");
    expect(momentWithin(at(2026, 12, 31, 9, 5), NOW)).toBe("Thu, Dec 31 at 09:05");
  });

  it("is only a time today and only a date otherwise, where there is little room", () => {
    expect(shortMoment(at(2026, 12, 18, 9, 5), NOW)).toBe("09:05");
    expect(shortMoment(at(2026, 12, 17, 9, 5), NOW)).toBe("Dec 17");
    expect(shortMoment(at(2025, 12, 17, 9, 5), NOW)).toBe("Dec 17, 2025");
  });
});
