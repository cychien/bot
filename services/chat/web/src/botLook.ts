import type { BotView } from "../../src/clientwire";
import { type GemTraits, gemTraits } from "./gemDesign";
import { radians, round, stoneTraits, type StoneTraits } from "./stoneDesign";

type Pigment = { hue: number; lightness: number; chroma: number };

/** Starts the seed of a bot that is a gem. Every other seed is a river stone. */
const GEM = "gem-";
const GEM_ODDS = 1 / 3;
const CLAY = 52;

export const isGem = (seed: string) => seed.startsWith(GEM);

/** The seed of the look a bot has now. */
export const seedOf = (bot: Pick<BotView, "avatarSeed" | "look">) => bot.look ?? bot.avatarSeed;

/** A pale red reads as an error, so a red look gives clay. */
export function groundColor(seed: string) {
  const { hue, chroma } = isGem(seed) ? gemTraits(seed) : stoneTraits(seed);
  return { hue: hue > 10 && hue < CLAY ? CLAY : hue, chroma: chroma + 4 };
}

/** A pale ground in the bot's own color. */
export function lookTint(seed: string) {
  const { hue, chroma } = groundColor(seed);
  return `oklch(96.4% ${round(chroma * 0.225)}% ${hue})`;
}

/** Shades a control on that ground with more of its color, where the usual grey looks dirty. */
export function lookShade(seed: string, strength: number) {
  const { hue, chroma } = groundColor(seed);
  return `oklch(50% ${round(chroma * 1.1)}% ${hue} / ${strength})`;
}

function angularDistance(a: number, b: number) {
  const delta = Math.abs(a - b);
  return Math.min(delta, 360 - delta);
}

function alikeInColor(a: Pigment, b: Pigment) {
  const lab = ({ hue, chroma }: Pigment) => [chroma * Math.cos(radians(hue)), chroma * Math.sin(radians(hue))];
  const [from, to] = [lab(a), lab(b)];
  const distance = Math.hypot(from[0] - to[0], from[1] - to[1], a.lightness - b.lightness);
  return Math.max(0, 1 - distance / 19, 1 - angularDistance(a.hue, b.hue) / 60);
}

function alikeInShape(a: StoneTraits, b: StoneTraits) {
  const displacement = a.outline.reduce((sum, p, i) => sum + Math.hypot(p.x - b.outline[i].x, p.y - b.outline[i].y), 0);
  const shape = Math.max(0, 1 - displacement / a.outline.length / 10);
  const direction = Math.max(0, 1 - angularDistance(a.angle, b.angle) / 65);
  return shape + (a.pattern === b.pattern ? 1 : 0) + direction * 0.5;
}

type Look = { stone: StoneTraits; gem?: never } | { gem: GemTraits; stone?: never };

const lookOf = (seed: string): Look => isGem(seed) ? { gem: gemTraits(seed) } : { stone: stoneTraits(seed) };

function similarity(a: Look, b: Look) {
  const shape = a.stone && b.stone ? alikeInShape(a.stone, b.stone) : a.gem && b.gem && a.gem.cut === b.gem.cut ? 1.5 : 0;
  return (alikeInColor(a.stone ?? a.gem, b.stone ?? b.gem) + shape) ** 2;
}

/** The generated seed whose look is least like those of `seeds`. */
export function unlikeSeed(seeds: readonly string[], generate: () => string): string {
  const used = seeds.filter(Boolean).map(lookOf);
  let best = "";
  let lowest = Infinity;
  for (let i = 0; i < 32; i++) {
    const seed = generate();
    const look = lookOf(seed);
    const score = used.reduce((sum, other) => sum + similarity(look, other), 0);
    if (score === 0) return seed;
    if (score < lowest) {
      best = seed;
      lowest = score;
    }
  }
  return best;
}

/** Draws a look at random, a gem one time in three, unlike those in `seeds`. */
export function drawSeed(seeds: readonly string[]): string {
  const kind = Math.random() < GEM_ODDS ? GEM : "";
  return unlikeSeed(seeds, () => kind + crypto.randomUUID());
}
