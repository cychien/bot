// What a finger's taps on Stop do.
import { describe, expect, it } from "vitest";
import { stopTap } from "../src/stopTaps";

/** Taps at these times, on a button that turned from Send into Stop at 0; the times at which the bot is stopped. */
function stops(...taps: number[]): number[] {
  let asking = false;
  let changedAt = 0;
  return taps.filter((at) => {
    const does = stopTap(asking, at - changedAt);
    if (does === "ignore") return false;
    asking = does === "ask";
    changedAt = at;
    return does === "stop";
  });
}

describe("stopping with a finger", () => {
  it("takes a second tap", () => {
    expect(stops(5000)).toEqual([]);
    expect(stops(5000, 5600)).toEqual([5600]);
  });

  it("does not come of a double tap, on Send or on Stop", () => {
    expect(stops(200)).toEqual([]);
    expect(stops(200, 400)).toEqual([]);
    expect(stops(5000, 5250)).toEqual([]);
    expect(stops(5000, 5250, 5600)).toEqual([5600]);
  });
});
