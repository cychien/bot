import { describe, expect, it } from "vitest";
import { flip, hops, NOD, type StoneMove, tilt, WIGGLE } from "../src/ui/stoneMoves";

const offsets = (frames: Keyframe[]) => frames.map((frame) => frame.offset as number);
const rise = ({ body }: StoneMove) => Math.max(...body.map((frame) => -Number(/^0 (-?[\d.]+)/.exec(String(frame.translate))![1])));

describe("a stone's moves", () => {
  it("keeps every part of a hop on one clock, from start to end", () => {
    for (const move of [hops([6]), hops([9, 4]), hops([13, 6, 3], 1.2), flip(1)]) {
      for (const frames of [move.body, move.eyes!, move.shadow!, move.spin ?? move.body]) {
        const at = offsets(frames);
        expect(at[0]).toBe(0);
        expect(at.at(-1)).toBe(1);
        expect(at).toEqual([...at].sort((a, b) => a - b));
      }
    }
  });

  it("lands once for each jump, harder from higher up", () => {
    const { landings, ms } = hops([13, 6, 3]);
    expect(landings).toHaveLength(3);
    const forces = landings!.map(({ force }) => force);
    expect(forces).toEqual([...forces].sort((a, b) => b - a));
    for (const { at } of landings!) expect(at).toBeLessThan(ms);
  });

  it("stays up longer the higher it jumps, and lifts a heavy stone less", () => {
    expect(hops([12]).ms).toBeGreaterThan(hops([6]).ms);
    expect(rise(hops([9], 1.25))).toBeLessThan(rise(hops([9], 0.8)));
  });

  it("ends every move as it began", () => {
    for (const { body, eyes } of [hops([9, 4]), NOD, WIGGLE, tilt(8)]) {
      for (const frames of [body, eyes ?? body]) {
        for (const key of ["translate", "scale", "rotate"] as const) expect(frames.at(-1)![key]).toBe(frames[0]![key]);
      }
    }
  });
});
