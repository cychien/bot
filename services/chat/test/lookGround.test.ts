import { describe, expect, it } from "vitest";
import { gemTraits } from "../web/src/gemDesign";
import { lookGround } from "../web/src/lookGround";
import { stoneTraits } from "../web/src/stoneDesign";

const seeds = Array.from({ length: 300 }, (_, i) => [`stone-${i}`, `gem-${i}`]).flat();
const grounds = new Map(seeds.map((seed) => [seed, lookGround(seed)]));
const lightness = (color: string) => Number(/^oklch\(([\d.]+)%/.exec(color)![1]);

describe("the ground of a bot's card", () => {
  it("gives every pattern and every cut a ground, the same each time", () => {
    expect(new Set(seeds.filter((seed) => !seed.startsWith("gem-")).map((seed) => stoneTraits(seed).pattern)).size).toBe(9);
    expect(new Set(seeds.filter((seed) => seed.startsWith("gem-")).map((seed) => gemTraits(seed).cut)).size).toBe(16);
    for (const [seed, ground] of grounds) {
      expect(ground.marks.length, seed).toBeGreaterThan(2);
      expect(ground.marks.length, seed).toBeLessThan(260);
      expect(JSON.stringify(ground), seed).not.toMatch(/NaN|Infinity|undefined/);
    }
    expect(lookGround("gem-7")).toEqual(grounds.get("gem-7"));
  });

  it("stays pale enough at rest for the card's words", () => {
    for (const [seed, { marks }] of grounds) {
      for (const { calm } of marks) expect(lightness(calm), seed).toBeGreaterThanOrEqual(89);
    }
  });

  it("looks different for each bot", () => {
    expect(new Set([...grounds.values()].map((ground) => JSON.stringify(ground.marks))).size).toBe(seeds.length);
  });
});
