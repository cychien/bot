import { groundColor, isGem } from "./botLook";
import { between, gemTraits, type GemTraits, LIGHT, polygon, rimOf, sparkle } from "./gemDesign";
import { curve, type Point, radians, randomInt, round, stoneTraits, type StoneTraits } from "./stoneDesign";

export const GROUND = { width: 400, height: 132 };

/** A part of the ground: its color at rest, and its color where light or water reaches it. */
type Mark = { path: string; width: number; calm: string; vivid: string };
export type Ground = { marks: Mark[]; edges: string; glare: string; sparkles: string[] };

type Tone = "light" | "deep";
type Shape = { path: string; width?: number; tone: Tone };
type Roll = ReturnType<typeof randomInt>;

/** The widths of a dome's steps, its rim the first. */
const DOME = [262, 246, 226, 206, 186, 166, 146, 126, 106, 86, 66, 46];
const MIDDLE: Point = { x: 292, y: 62 };
const REACH = 330;

const wrap = (degrees: number) => ((degrees % 360) + 360) % 360;

/** A smooth line that wanders by up to about 1. */
function wander(roll: Roll) {
  const waves = [[1, 0.011], [0.45, 0.027], [0.18, 0.058]].map(([height, pace]) => ({ height, pace: pace * (roll(80, 125) / 100), phase: radians(roll(0, 359)) }));
  return (at: number) => waves.reduce((sum, { height, pace, phase }) => sum + height * Math.sin(phase + at * pace), 0) / 1.3;
}

/** The layers of a stone, from one side of the card to the other. */
function layers(stone: StoneTraits, roll: Roll): Shape[] {
  const tilt = radians(((stone.angle % 180) - 90) / 6);
  const [cos, sin] = [Math.cos(tilt), Math.sin(tilt)];
  const along = Array.from({ length: 23 }, (_, i) => (i - 11) * (REACH / 11));
  const flow = wander(roll);
  const line = (y: number, bend: number, sway: number, own: (at: number) => number) =>
    along.map((x) => {
      const v = y + bend * (x / 150) ** 2 + sway * flow(x) + own(x);
      return { x: MIDDLE.x + x * cos - v * sin, y: MIDDLE.y + x * sin + v * cos };
    });
  const band = (y: number, thickness: number, tone: Tone, bend = 0, sway = 12): Shape => {
    const [upper, lower] = [wander(roll), wander(roll)];
    const wobble = Math.min(5, thickness * 0.24);
    const top = line(y, bend, sway, (x) => upper(x) * wobble);
    const bottom = line(y + thickness, bend, sway, (x) => lower(x) * wobble);
    return { path: curve(top) + curve(bottom.reverse()).replace("M", "L") + "Z", tone };
  };
  switch (stone.pattern) {
    case "ribbon":
      return [band(-34, roll(30, 42), "light", 26, 16), band(20, 9, "deep", 26, 16), band(37, 4, "deep", 26, 16)];
    case "tide":
      return [band(-6, 200, "deep", 0, 20), band(-15, 9, "light", 0, 20), band(30, 200, "deep", 0, 15), band(25, 5, "light", 0, 15)];
    case "cap":
      return [band(-240, 226, "light", -14, 14), band(-14, 5, "deep", -14, 14), band(38, 160, "deep", -14, 14)];
    case "strata":
      return [-78, -50, -30, -2, 22, 42, 66, 92].map((y, i) => band(y, [14, 7, 17, 10, 6, 15, 8, 18][i], i % 2 ? "deep" : "light", 30, 9));
    default:
      return [band(-58, 9, "light"), band(-36, 24, "light"), band(4, 7, "deep"), band(24, 15, "light"), band(54, 130, "deep")];
  }
}

/** The rings of an agate, or the plain arcs of a stone, around a point at the card's edge. */
function rings(stone: StoneTraits, roll: Roll): Shape[] {
  const agate = stone.pattern === "agate";
  const middle = { x: roll(290, 345), y: roll(0, 1) ? roll(96, 128) : roll(4, 34) };
  const lobes = Array.from({ length: 4 }, (_, i) => ({ height: agate ? 0.13 / (i + 1) : 0, phase: radians(roll(0, 359)), turns: i + 2 }));
  const ring = (radius: number) => curve(Array.from({ length: 48 }, (_, i) => {
    const turn = (i * Math.PI) / 24;
    const r = radius * (1 + lobes.reduce((sum, { height, phase, turns }) => sum + height * Math.cos(turns * turn + phase), 0));
    return { x: middle.x + r * Math.cos(turn) * 1.16, y: middle.y + r * Math.sin(turn) };
  }), true);
  const shapes: Shape[] = agate ? [{ path: ring(13), tone: "deep" }] : [];
  for (let radius = agate ? 24 : 26, i = 0; radius < 340; i++) {
    const width = agate ? [3, 9, 2, 5, 13, 2.5][i % 6] : [9, 4][i % 2];
    shapes.push({ path: ring(radius + width / 2), width, tone: i % (agate ? 3 : 2) ? "deep" : "light" });
    radius += width + (agate ? roll(3, 9) : 15);
  }
  return shapes;
}

/** Veins of quartz that split as they cross the card. */
function veins(roll: Roll): Shape[] {
  const shapes: Shape[] = [];
  const grow = (from: Point, heading: number, width: number, length: number) => {
    const points = [from];
    let at = from;
    let turn = heading;
    for (let i = 0; i < length; i++) {
      turn = heading + radians(roll(-34, 34));
      at = { x: at.x + Math.cos(turn) * 22, y: at.y + Math.sin(turn) * 22 };
      points.push(at);
      if (width > 1.6 && i > 0 && roll(0, 2) === 0) grow(at, heading + radians(roll(28, 62) * (roll(0, 1) ? 1 : -1)), width * 0.5, 7);
    }
    shapes.push({ path: curve(points), width: round(width), tone: width < 2.2 && roll(0, 2) === 0 ? "deep" : "light" });
  };
  const lean = roll(0, 1) ? 1 : -1;
  for (const x of [70, 205, 330]) grow({ x: x + roll(-24, 24), y: lean > 0 ? -20 : 152 }, radians(lean * roll(26, 48)), roll(40, 75) / 10, 15);
  return shapes;
}

/** Pebbles of other minerals, set in the stone. */
function flecks(roll: Roll): Shape[] {
  const shapes: Shape[] = [];
  const step = 31;
  for (let row = -1; row < 6; row++) {
    for (let column = 0; column < 14; column++) {
      if (roll(0, 9) < 2) continue;
      const size = roll(0, 4) === 0 ? roll(80, 130) / 10 : roll(20, 66) / 10;
      const middle = { x: (column + (row % 2 ? 0.5 : 0)) * step + roll(-8, 8), y: row * step * 0.82 + roll(-7, 7) };
      const [lean, flat] = [radians(roll(0, 179)), roll(62, 96) / 100];
      const pebble = Array.from({ length: 9 }, (_, i) => {
        const turn = (i * Math.PI) / 4.5;
        const r = size * (1 + roll(-12, 12) / 100);
        const [x, y] = [r * Math.cos(turn), r * flat * Math.sin(turn)];
        return { x: middle.x + x * Math.cos(lean) - y * Math.sin(lean), y: middle.y + x * Math.sin(lean) + y * Math.cos(lean) };
      });
      shapes.push({ path: curve(pebble, true), tone: roll(0, 2) === 0 ? "deep" : "light" });
    }
  }
  return shapes;
}

function stoneGround(seed: string): Ground {
  const stone = stoneTraits(seed);
  const roll = randomInt("ground:" + seed);
  const { hue, chroma } = groundColor(seed);
  const shapes = stone.pattern === "agate" || stone.pattern === "arcs" ? rings(stone, roll) : stone.pattern === "vein" ? veins(roll) : stone.pattern === "flecks" ? flecks(roll) : layers(stone, roll);
  const paint = (light: number, strength: number) => `oklch(${light}% ${round(chroma * strength)}% ${hue})`;
  const calm = { light: paint(98.8, 0.07), deep: paint(92.6, 0.5) };
  const vivid = { light: paint(99.6, 0.04), deep: paint(88, 0.86) };
  return { marks: shapes.map(({ path, width = 0, tone }) => ({ path, width, calm: calm[tone], vivid: vivid[tone] })), edges: "", glare: "", sparkles: [] };
}

/** The facets that a cut has around its middle, carried on past the card's edges. */
function brilliantFacets(gem: GemTraits, middle: Point): Point[][] {
  const rim = rimOf(gem.cut);
  const ring = (radius: number, twisted: boolean) => rim.map((p, i) => {
    const at = twisted ? between(p, rim[(i + 1) % rim.length], 0.5) : p;
    return { x: middle.x + at.x * radius, y: middle.y + at.y * radius * (gem.height / gem.width) };
  });
  const radii = [40, 74, 116, 168, 234, 318, 424];
  const nested = radii.map((radius, i) => ring(radius, i % 2 === 1));
  return [nested[0], ...nested.slice(1).flatMap((outer, r) => {
    const inner = nested[r];
    const next = (i: number) => (i + 1) % rim.length;
    return rim.flatMap((_, i) => r % 2 === 0
      ? [[inner[i], inner[next(i)], outer[i]], [inner[next(i)], outer[next(i)], outer[i]]]
      : [[inner[i], outer[i], outer[next(i)]], [inner[i], inner[next(i)], outer[next(i)]]]);
  })];
}

function steppedFacets(gem: GemTraits, middle: Point): Point[][] {
  const ring = (n: number) => {
    const [x, y] = [30 + n * 30, 16 + n * 24];
    const c = Math.min(x, y) * (gem.cut === "emerald" ? 0.55 : 0.3);
    return [[c - x, -y], [x - c, -y], [x, c - y], [x, y - c], [x - c, y], [c - x, y], [-x, y - c], [-x, c - y]].map(([dx, dy]) => ({ x: middle.x + dx, y: middle.y + dy }));
  };
  const nested = Array.from({ length: 11 }, (_, n) => ring(n));
  return [nested[0], ...nested.slice(1).flatMap((outer, r) => outer.map((p, i) => [nested[r][i], nested[r][(i + 1) % 8], outer[(i + 1) % 8], p]))];
}

/** A bed of crystals that grow from under the card, the far ones first. */
function crystalFacets(roll: Roll): Point[][] {
  const shard = (foot: number, half: number, tall: number, lean: number) => {
    const at = (across: number, up: number): Point => ({ x: foot + across * half + lean * up, y: GROUND.height + 14 - up });
    const shoulder = tall - half * 1.1;
    const [a, b, c, d, tip] = [at(-1, shoulder), at(-0.45, shoulder - half * 0.28), at(0.5, shoulder - half * 0.28), at(1, shoulder), at(0.1, tall)];
    return [[a, tip, b], [b, tip, c], [c, tip, d], [at(-1, 0), a, b, at(-0.45, 0)], [at(-0.45, 0), b, c, at(0.5, 0)], [at(0.5, 0), c, d, at(1, 0)]];
  };
  const bed = (count: number, low: number, high: number, wide: number) =>
    Array.from({ length: count }, (_, i) => {
      const foot = (i + 0.5) * (440 / count) - 20 + roll(-10, 10);
      return shard(foot, wide * (roll(80, 125) / 100), roll(low, high), (foot - 250) / 900 + roll(-8, 8) / 100);
    }).flat();
  return [...bed(6, 118, 172, 46), ...bed(6, 66, 112, 38), ...bed(6, 26, 58, 32)];
}

/** A dome's rim and the steps of light up to its top, which leans to where the light comes from. */
function domeFacets(gem: GemTraits, middle: Point): Point[][] {
  const oval = (radius: number) => Array.from({ length: 64 }, (_, i) => {
    const turn = (i * Math.PI) / 32;
    const lift = (DOME[0] - radius) * 0.24;
    return { x: middle.x - lift + Math.sin(turn) * radius, y: GROUND.height + 62 - lift - Math.cos(turn) * radius * (gem.height / gem.width) };
  });
  return DOME.map(oval);
}

/** Broad bands of light across the card, or the window that a dome mirrors. */
function glare(gem: GemTraits, middle: Point) {
  const [top, foot] = [-10, GROUND.height + 10];
  const pane = (from: number, to: number, [high, low]: readonly [number, number], lean: number) =>
    polygon([{ x: from + lean, y: high }, { x: to + lean, y: high }, { x: to, y: low }, { x: from, y: low }]);
  if (gem.cut !== "cabochon") return pane(middle.x - 96, middle.x - 40, [top, foot], 84) + pane(middle.x - 24, middle.x - 12, [top, foot], 84);
  return pane(214, 250, [34, 70], 9) + pane(256, 286, [31, 67], 9);
}

function facetsOf(gem: GemTraits, middle: Point, roll: Roll) {
  switch (gem.cut) {
    case "emerald":
    case "baguette":
      return steppedFacets(gem, middle);
    case "crystal":
    case "cluster":
      return crystalFacets(roll);
    case "cabochon":
      return domeFacets(gem, middle);
    default:
      return brilliantFacets(gem, middle);
  }
}

const onCard = (corners: Point[]) => {
  const [xs, ys] = [corners.map((p) => p.x), corners.map((p) => p.y)];
  return Math.max(...xs) > 0 && Math.min(...xs) < GROUND.width && Math.max(...ys) > 0 && Math.min(...ys) < GROUND.height;
};

function gemGround(seed: string): Ground {
  const gem = gemTraits(seed);
  const roll = randomInt("ground:" + seed);
  const { hue, chroma } = groundColor(seed);
  const middle = { x: roll(282, 322), y: roll(0, 1) ? roll(18, 40) : roll(92, 114) };
  const facets = facetsOf(gem, middle, roll).filter(onCard);
  const paint = (light: number, strength: number, shift: number) => `oklch(${round(Math.min(99.6, light))}% ${round(chroma * strength)}% ${round(wrap(hue + shift))})`;
  const marks = facets.map((corners, i) => {
    const x = corners.reduce((sum, p) => sum + p.x, 0) / corners.length;
    const y = corners.reduce((sum, p) => sum + p.y, 0) / corners.length;
    const smooth = gem.cut === "cabochon";
    const facing = smooth ? (i < 1 ? -1.1 : i / 7 - 0.3) : i === 0 && gem.cut !== "crystal" && gem.cut !== "cluster" ? 1.1 : Math.cos(Math.atan2(y - middle.y, x - middle.x) - LIGHT);
    const grain = smooth ? 0 : roll(-100, 100) / 100;
    const shift = gem.finish === "opal" ? (smooth ? i * 26 : roll(0, 359)) : gem.turn * (x / GROUND.width - 0.5) + roll(-8, 8);
    const flash = !smooth && roll(0, 6) === 0 && i > 0;
    return {
      path: polygon(corners),
      width: 0,
      calm: paint(95 + facing * 2.5 + grain * 2.4, 0.42 - grain * 0.14, shift),
      vivid: flash ? paint(99.2, 0.06, shift) : paint(90.5 + facing * 3.5 + grain * 4, 0.76 - grain * 0.2, shift),
    };
  });
  const corners = gem.cut === "cabochon" ? [] : facets.flat().filter((p) => p.x > 215 && p.x < 380 && p.y > 12 && p.y < GROUND.height - 12);
  const sparkles = corners.length ? [0, 1, 2].map((i) => sparkle(corners[roll(0, corners.length - 1)], [7, 4.5, 3.4][i])) : [];
  return { marks, edges: gem.cut === "cabochon" ? "" : facets.map(polygon).join(""), glare: glare(gem, middle), sparkles };
}

/** What the card of a bot is made of: its own stone or gem, seen from close by. */
export const lookGround = (seed: string): Ground => isGem(seed) ? gemGround(seed) : stoneGround(seed);
