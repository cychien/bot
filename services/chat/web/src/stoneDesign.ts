type Point = { x: number; y: number };
type Band = { path: string; width: number; dark: boolean };
const PATTERNS = ["ribbon", "tide", "layers", "agate", "flecks", "vein", "cap", "arcs", "strata"] as const;

function randomInt(seed: string) {
  let state = 0x811c9dc5;
  for (const char of seed) state = Math.imul(state ^ char.codePointAt(0)!, 0x01000193);
  return (min: number, max: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return min + Math.floor((state / 2 ** 32) * (max - min + 1));
  };
}

const radians = (degrees: number) => degrees * Math.PI / 180;
const round = (n: number) => Math.round(n * 100) / 100;
const point = ({ x, y }: Point) => `${round(x)} ${round(y)}`;

const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

function curve(points: Point[], closed = false) {
  const first = points[0];
  const last = points[points.length - 1];
  let path = "M" + (closed ? point(mid(last, first)) : point(first));
  for (let i = closed ? 0 : 1; i < points.length - 1; i++) {
    path += `Q${point(points[i])} ${point(mid(points[i], points[i + 1]))}`;
  }
  return path + (closed ? `Q${point(last)} ${point(mid(last, first))}Z` : `L${point(last)}`);
}

// Fit the quadratic curve's extrema, since its control points can sit outside the painted stone.
function fitAxis(values: number[], size: number) {
  const extrema = values.map((control, i) => {
    const start = (values[(i + values.length - 1) % values.length] + control) / 2;
    const end = (control + values[(i + 1) % values.length]) / 2;
    const t = (start - control) / (start - 2 * control + end);
    return t > 0 && t < 1 ? start + t * (control - start) : start;
  });
  const min = Math.min(...extrema);
  const max = Math.max(...extrema);
  return values.map((n) => ((n - min) / (max - min) - 0.5) * size);
}

const EYE_REACH = { x: 4.4, y: 8 };

/** How far the eyes can look to each side before one would leave the stone. */
function gazeRoom(outline: Point[], spacing: number) {
  let left = Infinity;
  let right = Infinity;
  outline.forEach((control, i) => {
    const start = mid(outline[(i + outline.length - 1) % outline.length], control);
    const end = mid(control, outline[(i + 1) % outline.length]);
    for (let t = 0; t < 1; t += 0.125) {
      const at = (axis: "x" | "y") => (1 - t) ** 2 * start[axis] + 2 * t * (1 - t) * control[axis] + t ** 2 * end[axis];
      const x = at("x");
      if (Math.abs(at("y")) > EYE_REACH.y) continue;
      if (x < 0) left = Math.min(left, -x);
      else right = Math.min(right, x);
    }
  });
  const room = (edge: number) => Math.max(0, edge - spacing - EYE_REACH.x);
  return { left: room(left), right: room(right) };
}

function silhouette(seed: string) {
  const roll = randomInt("shape:" + seed);
  const width = roll(51, 81);
  const height = roll(Math.max(42, 111 - width), Math.min(74, 139 - width));
  const lobes = roll(2, 5);
  const depth = roll(2, 24 - 2 * lobes) / 100;
  const phase = radians(roll(0, 359));
  const taper = roll(-26, 26) / 100;
  const lean = roll(-20, 20) / 100;
  const exponent = roll(18, 38) / 10;
  const points = Array.from({ length: 16 }, (_, i) => {
    const angle = i * Math.PI / 8;
    const x = Math.cos(angle);
    const y = Math.sin(angle);
    const radius = (Math.abs(x) ** exponent + Math.abs(y) ** exponent) ** (-1 / exponent);
    const r = radius * (1 + depth * Math.cos(lobes * angle + phase) + roll(-4, 4) / 100);
    return { x: r * (x * (1 + taper * y) + lean * y), y: r * y };
  });
  const xs = fitAxis(points.map((p) => p.x), width);
  const ys = fitAxis(points.map((p) => p.y), height);
  return { width, height, outline: xs.map((x, i) => ({ x, y: ys[i] })) };
}

function pigment(seed: string) {
  const color = randomInt("color:" + seed);
  const hue = color(0, 359);
  const lightness = color(55, 79) + Math.max(0, Math.round(9 - Math.abs(hue - 92) / 6));
  return { hue, lightness, chroma: color(5, 19) };
}

const CLAY = 52;

/** A pale ground in the stone's own color. A pale red reads as an error, so a red stone gives clay. */
export function stoneTint(seed: string) {
  const { hue, chroma } = pigment(seed);
  return `oklch(96.4% ${round((chroma + 4) * 0.225)}% ${hue > 10 && hue < CLAY ? CLAY : hue})`;
}

function traits(seed: string) {
  const { hue, lightness, chroma } = pigment(seed);
  const pattern = randomInt("pattern:" + seed);
  return {
    ...silhouette(seed),
    hue, lightness, chroma,
    a: chroma * Math.cos(radians(hue)),
    b: chroma * Math.sin(radians(hue)),
    pattern: PATTERNS[pattern(0, PATTERNS.length - 1)],
    angle: pattern(0, 359),
  };
}

type Traits = ReturnType<typeof traits>;

function angularDistance(a: number, b: number) {
  const delta = Math.abs(a - b);
  return Math.min(delta, 360 - delta);
}

function similarity(a: Traits, b: Traits) {
  const labDistance = Math.hypot(a.a - b.a, a.b - b.b, a.lightness - b.lightness);
  const color = Math.max(0, 1 - labDistance / 19, 1 - angularDistance(a.hue, b.hue) / 60);
  const displacement = a.outline.reduce((sum, p, i) => sum + Math.hypot(p.x - b.outline[i].x, p.y - b.outline[i].y), 0);
  const shape = Math.max(0, 1 - displacement / a.outline.length / 10);
  const pattern = a.pattern === b.pattern ? 1 : 0;
  const direction = Math.max(0, 1 - angularDistance(a.angle, b.angle) / 65);
  return (color + shape + pattern + direction * 0.5) ** 2;
}

export function newStoneSeed(seeds: readonly string[], generate: () => string = () => crypto.randomUUID()): string {
  const used = seeds.filter(Boolean).map(traits);
  let best = "";
  let lowest = Infinity;
  for (let i = 0; i < 32; i++) {
    const seed = generate();
    const stone = traits(seed);
    const score = used.reduce((sum, other) => sum + similarity(stone, other), 0);
    if (score === 0) return seed;
    if (score < lowest) {
      best = seed;
      lowest = score;
    }
  }
  return best;
}

function markings(seed: string, stone: Traits, spacing: number) {
  const roll = randomInt("veins:" + seed);
  const angle = radians(stone.angle);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const rotated = stone.outline.map(({ x, y }) => ({ x: x * cos + y * sin, y: y * cos - x * sin }));
  const peak = rotated.reduce((a, b) => a.y > b.y ? a : b);
  const edge = peak.y * 0.96;
  const inner = Math.abs(sin) * spacing + 5.5;
  const room = Math.max(5, edge - inner);
  const bands: Band[] = [];
  const phase = radians(roll(0, 359));
  const frequency = roll(6, 18) / 100;
  const wave = (x: number) => Math.sin(phase + frequency * x);
  const stripe = (offset: number, thickness: number, dark = false, bend = 0) => {
    const width = thickness * room;
    const points = Array.from({ length: 15 }, (_, i) => {
      const x = (i - 7) * 8;
      const y = inner + width / 2 + room * (offset + bend * (x / 36) ** 2 + wave(x) * 0.13 + roll(-4, 4) / 100);
      return { x, y: Math.max(inner + width / 2, y) };
    });
    const path = curve(points);
    bands.push({ path: width ? path : path + "V60H-56Z", width: round(width), dark });
  };
  switch (stone.pattern) {
    case "ribbon":
      stripe(0.1, roll(24, 42) / 100, false, 0.32);
      stripe(0.65, 0.1, true, 0.32);
      break;
    case "tide":
      stripe(0.39, 0, true);
      stripe(0.14, 0.16);
      break;
    case "layers":
      stripe(0.1, 0.1);
      stripe(0.32, 0.24);
      stripe(0.67, 0, true);
      break;
    case "cap":
      stripe(roll(15, 38) / 100, 0);
      stripe(0.67, 0, true, -0.2);
      break;
    case "strata":
      stripe(0.08, 0.12, true, 0.26);
      stripe(0.29, 0.16, false, 0.26);
      stripe(0.55, 0.12, false, 0.26);
      break;
    case "vein": {
      const split = Math.round(peak.x * 0.5) + roll(-7, 7);
      const join = point({ x: split, y: inner + Math.max(2, room * 0.3) });
      const branch = `M${join}Q${split + roll(-14, 14)} ${round(edge * 0.86)} ${split + roll(-22, 22)} 56`;
      bands.push({ path: branch, width: roll(2, 4), dark: false });
      bands.push({ path: `M-55 23Q-26 ${round(inner + 2)} ${join}T55 30`, width: 4, dark: false });
      break;
    }
    case "arcs":
    case "agate": {
      const x = Math.round(peak.x * 0.7) + roll(-5, 5);
      const y = edge + roll(1, 9);
      const radius = y - inner - 2;
      const ring = (r: number) => `M${round(x - r)} ${round(y)}a${round(r)} ${round(r)} 0 0 1 ${round(r * 2)} 0`;
      bands.push({ path: ring(radius), width: 3.5, dark: false });
      bands.push({ path: ring(radius * 0.67), width: 2, dark: stone.pattern === "agate" });
      if (stone.pattern === "agate") stripe(0.72, 0, true);
      else stripe(0.04, 0.12, true, 0.25);
      break;
    }
    case "flecks": {
      const count = roll(4, 7);
      for (let i = 0; i < count; i++) {
        const radius = roll(18, 45) / 10;
        const x = round(peak.x * 0.5 + (i - (count - 1) / 2) * 9 + roll(-2, 2));
        const y = inner + radius + room * roll(2, 35) / 100;
        bands.push({ path: `M${x} ${round(y)}h.01`, width: radius * 2, dark: roll(0, 3) === 0 });
      }
      break;
    }
  }
  if (room < 12 || stone.pattern === "flecks" || stone.pattern === "vein" || roll(0, 2) === 0) {
    const opposite = -Math.min(...rotated.map((p) => p.y));
    const depth = Math.max(4, opposite - inner);
    const line = curve(Array.from({ length: 9 }, (_, i) => {
      const x = (i - 4) * 12;
      return { x, y: -inner - depth * (0.5 + 0.18 * wave(x) + roll(-10, 10) / 100) };
    }));
    const cap = roll(0, 1);
    bands.push({ path: cap ? line + "V-55H-48Z" : line, width: cap ? 0 : round(depth * 0.32), dark: roll(0, 1) === 1 });
  }
  return bands;
}

export function stoneDesign(seed: string) {
  const stone = traits(seed);
  const { hue, lightness, chroma, width, height, angle, outline } = stone;
  const roll = randomInt("detail:" + seed);
  const spacing = roll(105, 126) / 10;
  const tint = roll(-42, 42);
  const paint = (light: number, intensity = chroma, shift = 0) => `oklch(${light}% ${intensity / 100} ${hue + shift})`;
  return {
    path: curve(outline, true),
    width, height, angle, spacing,
    gaze: gazeRoom(outline, spacing),
    highlight: paint(lightness + 4),
    body: paint(lightness),
    shadow: paint(lightness - 10, chroma, 6),
    accent: paint(lightness - 23, chroma, tint),
    quartz: paint(97, 3, tint),
    markings: markings(seed, stone, spacing),
    opacity: roll(43, 68) / 100,
    specks: Array.from({ length: 48 }, () => `M${roll(-width, width) / 2} ${roll(-height, height) / 2}h.1`).join(""),
  };
}
