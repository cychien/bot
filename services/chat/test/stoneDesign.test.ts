import { describe, expect, it } from "vitest";
import { drawSeed, isGem, lookShade, lookTint, unlikeSeed } from "../web/src/botLook";
import { gemDesign, gemTraits } from "../web/src/gemDesign";
import { stoneDesign } from "../web/src/stoneDesign";

describe("river stone avatars", () => {
  it("varies the body color, outline and markings independently of specks and eye position", () => {
    const designs = Array.from({ length: 512 }, (_, i) => stoneDesign(`reference-${i}`));
    expect(new Set(designs.map((s) => s.body)).size).toBeGreaterThan(480);
    expect(new Set(designs.map((s) => s.path)).size).toBeGreaterThan(480);
    expect(new Set(designs.map((s) => JSON.stringify(s.markings))).size).toBeGreaterThan(480);
  });

  it("leaves the eyes room to look around, less on a narrow stone", () => {
    const stones = Array.from({ length: 512 }, (_, i) => stoneDesign(`reference-${i}`));
    for (const { gaze, spacing, width } of stones) {
      expect(gaze.left + gaze.right + 2 * spacing).toBeLessThan(width);
      expect(Math.min(gaze.left, gaze.right)).toBeGreaterThanOrEqual(0);
    }
    const room = (some: typeof stones) => some.reduce((sum, s) => sum + s.gaze.left + s.gaze.right, 0) / some.length;
    expect(room(stones.filter((s) => s.width > 70))).toBeGreaterThan(room(stones.filter((s) => s.width < 60)));
  });

  it("prefers a distinct candidate even when the first seed repeats", () => {
    const existing = "first";
    const candidates = [existing, "second"];
    expect(unlikeSeed([existing], () => candidates.shift() ?? existing)).toBe("second");
  });

  it("keeps previews stable and includes both upright and flat stones in a group", () => {
    const seeds: string[] = [];
    let candidate = 0;
    const first = stoneDesign("0");
    for (let i = 0; i < 8; i++) seeds.push(unlikeSeed(seeds, () => String(candidate++)));
    const stones = seeds.map(stoneDesign);
    expect(stones[0]).toEqual(first);
    expect(stones.some((s) => s.width > s.height * 1.4)).toBe(true);
    expect(stones.some((s) => s.height > s.width * 1.15)).toBe(true);
    expect(new Set(stones.map((s) => s.body)).size).toBe(stones.length);
    expect(new Set(stones.map((s) => s.path)).size).toBe(stones.length);
  });

  it("gives each stone a pale ground in its own hue, and never a red one", () => {
    const hues = Array.from({ length: 400 }, (_, i) => Number(/^oklch\(96\.4% [\d.]+% (\d+)\)$/.exec(lookTint(`stone-${i}`))![1]));
    expect(new Set(hues).size).toBeGreaterThan(100);
    expect(hues.filter((hue) => hue > 10 && hue < 52)).toEqual([]);
    expect(lookTint("stone-1")).toBe(lookTint("stone-1"));
  });

  it("lights up a control on that ground in the same hue, and lets the ground through", () => {
    for (const seed of ["stone-1", "gem-1"]) {
      const hue = /([\d.]+)\)$/.exec(lookTint(seed))![1];
      expect(lookShade(seed, 0.11)).toMatch(new RegExp(`^oklch\\(50% [\\d.]+% ${hue} / 0\\.11\\)$`));
    }
  });
});

describe("gem avatars", () => {
  const seeds = Array.from({ length: 512 }, (_, i) => `gem-${i}`);

  it("cuts gems in every shape and many colors", () => {
    expect(new Set(seeds.map((seed) => gemTraits(seed).cut)).size).toBe(16);
    expect(new Set(seeds.map((seed) => gemDesign(seed).body)).size).toBeGreaterThan(480);
  });

  it("keeps both eyes on the gem's front", () => {
    for (const seed of seeds) {
      const { gaze, spacing, width, height } = gemDesign(seed);
      expect(Math.min(gaze.left, gaze.right), seed).toBeGreaterThanOrEqual(0);
      expect(2 * spacing + gaze.left + gaze.right, seed).toBeLessThan(width);
      expect(Math.max(width, height), seed).toBeLessThan(90);
    }
  });

  it("draws both kinds, each time another look", () => {
    const drawn = Array.from({ length: 60 }, () => drawSeed(["first", "gem-1"]));
    expect(new Set(drawn).size).toBe(60);
    expect(drawn.some(isGem)).toBe(true);
    expect(drawn.every(isGem)).toBe(false);
    for (const seed of drawn) expect(seed.length).toBeLessThanOrEqual(64);
  });

  it("looks for another cut than those the owner has", () => {
    const [same, other] = [gemTraits("gem-0").cut, (seed: string) => gemTraits(seed).cut];
    const pool = seeds.slice(1, 33);
    expect(other(unlikeSeed(["gem-0"], () => pool.shift()!))).not.toBe(same);
  });
});
