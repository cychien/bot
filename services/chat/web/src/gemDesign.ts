import { gazeRoom, type Point, point, radians, randomInt, round } from "./stoneDesign";

type Facet = { path: string; color: string };
const CUTS = ["round", "oval", "cushion", "pear", "heart", "hexagon", "star", "trillion", "shield", "kite", "emerald", "baguette", "diamond", "crystal", "cluster", "cabochon"] as const;
type Cut = (typeof CUTS)[number];
const FINISHES = ["plain", "plain", "plain", "plain", "plain", "twoTone", "twoTone", "twoTone", "opal", "clear"] as const;

/** Each cut's least and most width and height, and how far its eyes sit from the middle. */
const SIZES: Record<Cut, { width: [number, number]; height: [number, number]; eyes: number }> = {
  round: { width: [66, 72], height: [66, 72], eyes: 0 },
  oval: { width: [74, 82], height: [56, 62], eyes: 0 },
  cushion: { width: [66, 76], height: [60, 68], eyes: 0 },
  pear: { width: [62, 68], height: [74, 80], eyes: 9 },
  heart: { width: [74, 80], height: [66, 72], eyes: -6 },
  hexagon: { width: [72, 78], height: [62, 68], eyes: 0 },
  star: { width: [82, 88], height: [78, 84], eyes: 2 },
  trillion: { width: [76, 82], height: [68, 74], eyes: -8 },
  shield: { width: [64, 70], height: [72, 78], eyes: -7 },
  kite: { width: [74, 80], height: [78, 84], eyes: -9 },
  emerald: { width: [64, 80], height: [58, 70], eyes: 0 },
  baguette: { width: [58, 62], height: [76, 82], eyes: 0 },
  diamond: { width: [78, 84], height: [64, 70], eyes: -5 },
  crystal: { width: [56, 62], height: [80, 86], eyes: 9 },
  cluster: { width: [84, 88], height: [78, 84], eyes: 9 },
  cabochon: { width: [66, 80], height: [56, 64], eyes: 0 },
};

/** The right half of a cut that no formula gives, from the top to the bottom. */
const HALVES: Partial<Record<Cut, readonly (readonly [number, number])[]>> = {
  heart: [[0, -0.66], [0.34, -0.97], [0.68, -0.98], [0.95, -0.7], [1, -0.3], [0.86, 0.1], [0.6, 0.45], [0.3, 0.76], [0, 1]],
  shield: [[0, -0.9], [0.5, -0.92], [0.95, -1], [0.99, -0.5], [0.95, 0], [0.82, 0.36], [0.58, 0.66], [0.3, 0.86], [0, 1]],
  kite: [[0, -1], [0.52, -0.66], [1, -0.28], [0.54, 0.34], [0, 1]],
};
const SIDES: Partial<Record<Cut, number>> = { hexagon: 6, star: 5, trillion: 6, kite: 4 };

export const LIGHT = radians(-125);

export function gemTraits(seed: string) {
  const shape = randomInt("cut:" + seed);
  const cut = CUTS[shape(0, CUTS.length - 1)];
  const size = SIZES[cut];
  const width = shape(...size.width);
  const height = cut === "round" ? width : shape(...size.height);
  const color = randomInt("color:" + seed);
  const hue = color(0, 359);
  const finish = FINISHES[color(0, FINISHES.length - 1)];
  const pale = { clear: { lightness: 86, chroma: 2 }, opal: { lightness: 85, chroma: 7 } };
  const rich = { lightness: color(62, 71) + Math.max(0, Math.round(13 - Math.abs(hue - 95) / 5)), chroma: color(14, 19) };
  const turn = color(55, 110) * (color(0, 1) ? 1 : -1);
  return { cut, width, height, eyes: size.eyes, hue, finish, turn: finish === "twoTone" || finish === "opal" ? turn : 0, ...(finish === "clear" || finish === "opal" ? pale[finish] : rich) };
}

export type GemTraits = ReturnType<typeof gemTraits>;

/** One of the points of the cut's outline, clockwise from the top, before it is fitted to its size. */
function rimAt(cut: Cut, i: number, sides: number): Point {
  const half = HALVES[cut];
  if (half) {
    const [x, y] = half[i > sides ? 2 * sides - i : i];
    return { x: i > sides ? -x : x, y };
  }
  const turn = (i * Math.PI) / sides;
  const x = Math.sin(turn);
  const y = -Math.cos(turn);
  const out = (r: number) => ({ x: r * x, y: r * y });
  switch (cut) {
    case "cushion":
      return out((Math.abs(x) ** 3.2 + Math.abs(y) ** 3.2) ** (-1 / 3.2));
    case "star":
      return out(i % 2 ? 0.64 : 1);
    case "trillion":
      return out([0.66, 0.75, 1, 0.75][i % 4]);
    case "pear":
      return { x: x * Math.sin(turn / 2) ** 0.9, y };
    default:
      return { x, y };
  }
}

/** The cut's outline around its middle, within about one unit of it. */
export function rimOf(cut: Cut): Point[] {
  const sides = SIDES[cut] ?? 8;
  return Array.from({ length: sides * 2 }, (_, i) => rimAt(cut, i, sides));
}

function fit(points: Point[], width: number, height: number) {
  const axis = (key: "x" | "y", size: number) => {
    const all = points.map((p) => p[key]);
    const min = Math.min(...all);
    const max = Math.max(...all);
    return all.map((n) => ((n - min) / (max - min) - 0.5) * size);
  };
  const ys = axis("y", height);
  return axis("x", width).map((x, i) => ({ x, y: ys[i] }));
}

export const polygon = (points: Point[]) => `M${points.map(point).join("L")}Z`;
export const between = (a: Point, b: Point, t: number): Point => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** The polygon with its corners worn round. */
function worn(corners: Point[]) {
  const toward = (from: Point, to: Point) => between(from, to, Math.min(0.4, 3.5 / Math.hypot(to.x - from.x, to.y - from.y)));
  return corners.map((corner, i) => {
    const before = corners[(i + corners.length - 1) % corners.length];
    const after = corners[(i + 1) % corners.length];
    return `${i ? "L" : "M"}${point(toward(corner, before))}Q${point(corner)} ${point(toward(corner, after))}`;
  }).join("") + "Z";
}

/** Its solid parts, its large flat front, the facets around that, and where it sparkles. */
type Cutting = { solids: Point[][]; table: Point[]; crown: Point[][]; sparkle: Point };

/** The brilliant cut: a table, and around it stars, kites and the small facets of the rim. */
function brilliant({ cut, width, height, eyes }: GemTraits): Cutting {
  const rim = rimOf(cut);
  const sides = rim.length / 2;
  if (cut === "hexagon") for (let i = 0; i < rim.length; i += 2) rim[i] = between(rim[(i + rim.length - 1) % rim.length], rim[i + 1], 0.5);
  const outline = fit(rim, width, height);
  const middle = { x: 0, y: eyes };
  const at = (i: number) => outline[i % outline.length];
  const table = Array.from({ length: sides }, (_, i) => between(middle, at(2 * i), 0.6));
  const waist = Array.from({ length: sides }, (_, i) => between(middle, at(2 * i + 1), 0.76));
  const crown = table.flatMap((corner, i) => {
    const before = waist[(i + sides - 1) % sides];
    const after = waist[i];
    return [
      [corner, after, table[(i + 1) % sides]],
      [corner, before, at(2 * i), after],
      [after, at(2 * i), at(2 * i + 1)],
      [after, at(2 * i + 1), at(2 * i + 2)],
    ];
  });
  return { solids: [outline], table, crown, sparkle: between(middle, outline[cut === "pear" || cut === "heart" ? 3 : 2], 0.8) };
}

/** The step cut: straight rims, one inside the other. */
function stepped({ cut, width, height }: GemTraits): Cutting {
  const corner = Math.min(width, height) * (cut === "emerald" ? 0.27 : 0.1);
  const ring = (inset: number): Point[] => {
    const [x, y, c] = [width / 2 - inset, height / 2 - inset, Math.max(1.5, corner - inset * 0.586)];
    return [{ x: c - x, y: -y }, { x: x - c, y: -y }, { x, y: c - y }, { x, y: y - c }, { x: x - c, y }, { x: c - x, y }, { x: -x, y: y - c }, { x: -x, y: c - y }];
  };
  const rings = [ring(0), ring(7), ring(13.5)];
  const crown = rings.slice(1).flatMap((inner, r) => inner.map((p, i) => [rings[r][i], rings[r][(i + 1) % 8], inner[(i + 1) % 8], p]));
  return { solids: [rings[0]], table: rings[2], crown, sparkle: between({ x: 0, y: 0 }, rings[0][2], 0.8) };
}

/** A diamond from its side, with its eyes on the large facet under the rim. */
function profile({ width, height, eyes }: GemTraits): Cutting {
  const [x, top, rim] = [width / 2, -height / 2, -height / 2 + height * 0.29];
  const [a, b, c] = [-0.6, 0, 0.6].map((n) => ({ x: n * x, y: top }));
  const [d, e, f, g] = [-1, -0.58, 0.58, 1].map((n) => ({ x: n * x, y: rim }));
  const tip = { x: 0, y: height / 2 };
  return { solids: [[a, c, g, tip, d]], table: [e, f, tip], crown: [[d, a, e], [a, b, e], [e, b, f], [b, c, f], [f, c, g], [d, e, tip], [f, g, tip]], sparkle: between({ x: 0, y: eyes }, c, 0.8) };
}

/** A crystal as it grew, its point up; in a cluster two smaller ones lean out behind it. */
function grown({ cut, width, height }: GemTraits): Cutting {
  const [x, top, foot] = [cut === "cluster" ? 27 : width / 2, -height / 2, height / 2];
  const shoulder = top + height * 0.3;
  const apex = { x: x * 0.12, y: top };
  const [a, b, c, d] = [{ x: -x, y: shoulder }, { x: -x * 0.6, y: shoulder + 5 }, { x: x * 0.6, y: shoulder + 5 }, { x, y: shoulder }];
  const [e, f, g, h] = [{ x: x * 0.94, y: foot - 5 }, { x: x * 0.6, y: foot }, { x: -x * 0.6, y: foot }, { x: -x * 0.94, y: foot - 5 }];
  const main = [a, apex, d, e, f, g, h];
  const crown = [[a, apex, b], [b, apex, c], [c, apex, d], [a, b, g, h], [c, d, e, f]];
  const sparkle = { x: x * 0.4, y: shoulder + 4 };
  if (cut !== "cluster") return { solids: [main], table: [b, c, f, g], crown, sparkle };
  const side = (to: 1 | -1, rise: number) => {
    const at = (across: number, up: number) => ({ x: to * across * (width / 2), y: foot - up * height });
    const [tip, inner, ridge, outer] = [at(0.9, rise), at(0.5, rise - 0.08), at(0.78, rise - 0.2), at(1, rise - 0.17)];
    const [low, mid, end] = [at(0.1, 0.02), at(0.5, 0), at(0.72, 0.05)];
    const solid = [inner, tip, outer, end, mid, low];
    return { solid: to > 0 ? solid : solid.reverse(), faces: [[inner, tip, ridge], [tip, outer, ridge], [inner, ridge, mid, low], [ridge, outer, end, mid]] };
  };
  const [left, right] = [side(-1, 0.56), side(1, 0.68)];
  return { solids: [left.solid, right.solid, main], table: [b, c, f, g], crown: [...left.faces, ...right.faces, main, ...crown], sparkle };
}

/** A smooth dome in a narrow rim. */
function domed({ width, height }: GemTraits): Cutting {
  const ring = (scale: number) => Array.from({ length: 32 }, (_, i) => {
    const turn = (i * Math.PI) / 16;
    return { x: Math.sin(turn) * scale * (width / 2), y: -Math.cos(turn) * scale * (height / 2) };
  });
  const [outer, inner] = [ring(1), ring(0.86)];
  return { solids: [outer], table: inner, crown: outer.map((p, i) => [p, outer[(i + 1) % 32], inner[(i + 1) % 32], inner[i]]), sparkle: { x: width * 0.3, y: -height * 0.2 } };
}

function cuttingOf(gem: GemTraits): Cutting {
  switch (gem.cut) {
    case "emerald":
    case "baguette":
      return stepped(gem);
    case "diamond":
      return profile(gem);
    case "crystal":
    case "cluster":
      return grown(gem);
    case "cabochon":
      return domed(gem);
    default:
      return brilliant(gem);
  }
}

/** Two slanted bands of light over the table. */
function glare(table: Point[]) {
  const xs = table.map((p) => p.x);
  const ys = table.map((p) => p.y);
  const [left, top, bottom] = [Math.min(...xs), Math.min(...ys), Math.max(...ys)];
  const wide = Math.max(...xs) - left;
  const lean = (bottom - top) * 0.6;
  const band = (from: number, to: number) => polygon([{ x: left + wide * from + lean, y: top }, { x: left + wide * to + lean, y: top }, { x: left + wide * to, y: bottom }, { x: left + wide * from, y: bottom }]);
  return band(-0.18, 0.12) + band(0.2, 0.28);
}

/** The window that a dome mirrors, and the light that comes out again below. */
function dome(width: number, height: number) {
  const oval = (x: number, y: number, rx: number, ry: number) => {
    const [cos, sin] = [Math.cos(radians(-14)), Math.sin(radians(-14))];
    return polygon(Array.from({ length: 24 }, (_, i) => {
      const [u, v] = [Math.cos((i * Math.PI) / 12) * rx, Math.sin((i * Math.PI) / 12) * ry];
      return { x: x + u * cos - v * sin, y: y + u * sin + v * cos };
    }));
  };
  return oval(-width * 0.13, -height * 0.26, width * 0.21, height * 0.1) + oval(width * 0.15, -height * 0.33, width * 0.035, height * 0.04) + oval(width * 0.08, height * 0.27, width * 0.2, height * 0.05);
}

export function sparkle({ x, y }: Point, size: number) {
  const tips = [[0, -size], [size, 0], [0, size], [-size, 0]].map(([dx, dy]) => point({ x: x + dx, y: y + dy }));
  const waist = [[1, -1], [1, 1], [-1, 1], [-1, -1]].map(([dx, dy]) => point({ x: x + dx * size * 0.14, y: y + dy * size * 0.14 }));
  return `M${tips[0]}` + waist.map((w, i) => `Q${w} ${tips[(i + 1) % 4]}`).join("") + "Z";
}

export function gemDesign(seed: string) {
  const gem = gemTraits(seed);
  const { cut, width, height, eyes, hue, finish, turn, lightness, chroma } = gem;
  const { solids, table, crown, sparkle: shine } = cuttingOf(gem);
  const roll = randomInt("facets:" + seed);
  const paint = (light: number, shift = 0, intensity = chroma) => `oklch(${round(Math.min(98, light))}% ${round(intensity) / 100} ${round(hue + shift)})`;
  const contrast = finish === "opal" ? 7 : 13;
  const facets: Facet[] = crown.map((corners, i) => {
    const x = corners.reduce((sum, p) => sum + p.x, 0) / corners.length;
    const y = corners.reduce((sum, p) => sum + p.y, 0) / corners.length;
    const facing = Math.cos(Math.atan2(y - eyes, x) - LIGHT);
    const light = lightness + facing * contrast + (cut === "cabochon" ? -4 : roll(-7, 7));
    const shift = finish === "opal" ? (cut === "cabochon" ? (i * 360) / crown.length : roll(0, 359)) : roll(-9, 9) + turn * (y / height + 0.5);
    return { path: polygon(corners), color: paint(light, shift, finish === "opal" ? 9 : chroma) };
  });
  const spacing = roll(105, 118) / 10;
  return {
    path: solids.map(worn).join(""),
    width, height, eyes,
    spacing,
    gaze: gazeRoom(table.map(({ x, y }) => ({ x, y: y - eyes })), spacing),
    facets,
    edges: cut === "cabochon" ? "" : facets.map((facet) => facet.path).join(""),
    table: polygon(table),
    glare: cut === "cabochon" ? dome(width, height) : glare(table),
    sparkle: sparkle(shine, roll(50, 64) / 10),
    highlight: paint(lightness + (finish === "opal" ? 10 : 15), turn * 0.2, chroma * (turn ? 0.8 : 0.6)),
    body: paint(lightness + 3, turn * 0.8),
    cast: paint(46, turn * 0.8, 6),
    edge: paint(lightness + 20, turn * 0.5, chroma * 0.4),
  };
}
