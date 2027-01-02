import { move } from "./motion";

/** One movement of a stone: each part's keyframes carry their own easing and play linearly over `ms`. Lengths are in the stone's units. */
export interface StoneMove {
  readonly ms: number;
  readonly body: Keyframe[];
  /** The face, which follows the body a moment late. */
  readonly eyes?: Keyframe[];
  readonly shadow?: Keyframe[];
  /** Turns it around its own middle. */
  readonly spin?: Keyframe[];
  /** When it hits the ground, and how hard from 0 to 1. */
  readonly landings?: readonly { readonly at: number; readonly force: number }[];
}

export const SWAY: Keyframe[] = [
  { rotate: "0deg", easing: "ease-out" },
  { rotate: "2deg", offset: 0.25, easing: "ease-in-out" },
  { rotate: "-2deg", offset: 0.75, easing: "ease-in" },
  { rotate: "0deg" },
];

const RISE = "cubic-bezier(.2,.6,.4,1)";
const FALL = "cubic-bezier(.6,0,.8,.4)";
const CROUCH_MS = 120;
const PUSH_MS = 50;
const IMPACT_MS = 60;
const REST_MS = 260;

/** A large stone is heavier: it jumps less high and is squashed more. */
export function weightOf(stone: SVGSVGElement): number {
  const { width, height } = stone.viewBox.baseVal;
  return Math.min(1.25, Math.max(0.8, (width * height) / 4700));
}

const airtime = (height: number) => 115 * Math.sqrt(height);

/** Crouches, then jumps to each of `heights` in turn. What goes higher stays up longer, as it does when it falls for real. */
export function hops(heights: readonly number[], weight = 1): StoneMove {
  const body: [number, Keyframe][] = [[0, { translate: "0 0", scale: "1 1", easing: "cubic-bezier(.3,0,.3,1)" }]];
  const eyes: [number, Keyframe][] = [[0, { translate: "0 0", easing: "ease-out" }]];
  const shadow: [number, Keyframe][] = [[0, { scale: "1", opacity: 1 }]];
  const landings: { at: number; force: number }[] = [];
  const squash = (height: number) => Math.min(0.18, 0.05 + height * 0.009) * Math.sqrt(weight);
  const wide = (s: number) => `${1 + s * 0.75} ${1 - s}`;
  const tall = (s: number) => `${1 - s * 0.45} ${1 + s * 0.6}`;

  let now = CROUCH_MS;
  body.push([now, { translate: "0 0", scale: wide(squash(heights[0]!)), easing: "ease-in" }]);
  eyes.push([now, { translate: "0 1px", easing: "ease-in" }]);
  for (const height of heights) {
    const up = height / weight;
    const s = squash(height);
    now += PUSH_MS;
    body.push([now, { translate: "0 0", scale: tall(s), easing: RISE }]);
    eyes.push([now, { translate: `0 ${s * 11}px`, easing: "ease-out" }]);
    shadow.push([now, { scale: "1", opacity: 1, easing: RISE }]);
    now += airtime(height) / 2;
    body.push([now, { translate: `0 ${-up}px`, scale: "1 1", easing: FALL }]);
    eyes.push([now, { translate: `0 ${-s * 5}px`, easing: "ease-in" }]);
    shadow.push([now, { scale: String(1 - up * 0.026), opacity: 1 - up * 0.045, easing: FALL }]);
    now += airtime(height) / 2;
    body.push([now, { translate: "0 0", scale: tall(s * 0.8), easing: "ease-out" }]);
    eyes.push([now, { translate: `0 ${-s * 12}px`, easing: "ease-out" }]);
    shadow.push([now, { scale: "1", opacity: 1, easing: "ease-out" }]);
    landings.push({ at: now, force: Math.min(1, height / 15) });
    now += IMPACT_MS;
    body.push([now, { translate: "0 0", scale: wide(s), easing: "ease-in-out" }]);
    eyes.push([now, { translate: `0 ${s * 12}px`, easing: "ease-in-out" }]);
    shadow.push([now, { scale: String(1 + s * 0.6), opacity: 1, easing: "ease-in-out" }]);
  }
  const s = squash(heights.at(-1)!);
  body.push([now + REST_MS * 0.42, { translate: "0 0", scale: tall(s * 0.35), easing: "ease-in-out" }]);
  eyes.push([now + REST_MS * 0.5, { translate: `0 ${-s * 3}px`, easing: "ease-in-out" }]);
  now += REST_MS;
  body.push([now, { translate: "0 0", scale: "1 1" }]);
  eyes.push([now, { translate: "0 0" }]);
  shadow.push([now, { scale: "1", opacity: 1 }]);

  const timed = (frames: [number, Keyframe][]) => frames.map(([at, frame]) => ({ ...frame, offset: at / now }));
  return { ms: now, body: timed(body), eyes: timed(eyes), shadow: timed(shadow), landings };
}

/** A high jump with a whole turn in the air. */
export function flip(side: 1 | -1, weight = 1): StoneMove {
  const jump = hops([17, 4], weight);
  const offset = (ms: number) => ms / jump.ms;
  const off = CROUCH_MS + PUSH_MS;
  return {
    ...jump,
    spin: [
      { rotate: "0deg", offset: 0 },
      { rotate: "0deg", offset: offset(off), easing: "cubic-bezier(.35,.15,.55,.95)" },
      { rotate: `${360 * side}deg`, offset: offset(off + airtime(17) * 0.94) },
      { rotate: `${360 * side}deg`, offset: 1 },
    ],
  };
}

const turn = (degrees: number[]): Keyframe[] => degrees.map((deg) => ({ rotate: `${deg}deg`, easing: "ease-in-out" }));
const shift = (pixels: number[]): Keyframe[] => pixels.map((x) => ({ translate: `${x}px 0`, easing: "ease-in-out" }));

export const WIGGLE: StoneMove = { ms: 620, body: turn([0, -5, 5, -4, 3, 0]), eyes: shift([0, 0.9, -1.1, 0.9, -0.6, 0]) };

export const SHAKE: StoneMove = { ms: 400, body: shift([0, -3, 3, -2, 1, 0]) };

export const NOD: StoneMove = {
  ms: 420,
  body: [
    { scale: "1 1", easing: "cubic-bezier(.3,0,.3,1)" },
    { scale: "1.05 .92", offset: 0.3, easing: "ease-in-out" },
    { scale: ".985 1.025", offset: 0.65, easing: "ease-in-out" },
    { scale: "1 1" },
  ],
  eyes: [{ translate: "0 0", easing: "ease-out" }, { translate: "0 1.6px", offset: 0.38, easing: "ease-in-out" }, { translate: "0 -.5px", offset: 0.74, easing: "ease-in-out" }, { translate: "0 0" }],
};

export const tilt = (degrees: number, ms = 1500): StoneMove => ({
  ms,
  body: [
    { rotate: "0deg", easing: "cubic-bezier(.3,1.5,.5,1)" },
    { rotate: `${degrees}deg`, offset: 0.25 },
    { rotate: `${degrees}deg`, offset: 0.8, easing: "ease-in-out" },
    { rotate: "0deg" },
  ],
});

const SETTLE: Keyframe[] = [
  { scale: ".9 .9", rotate: "-5deg", easing: "cubic-bezier(.3,.6,.4,1)" },
  { scale: "1.02 1.02", rotate: "1deg", offset: 0.6, easing: "ease-in-out" },
  { scale: "1 1", rotate: "0deg" },
];

const TWINKLE: Keyframe[] = [
  { scale: ".4", rotate: "-20deg", easing: "cubic-bezier(.2,.7,.3,1)" },
  { scale: "1.25", rotate: "6deg", offset: 0.45, easing: "ease-in-out" },
  { scale: "1", rotate: "0deg" },
];

export function twinkle(stone: Element, delay = 0) {
  const sparkle = stone.querySelector(".gem-sparkle");
  if (sparkle) move(sparkle, TWINKLE, 620, { easing: "linear", delay, fill: "backwards" });
}

/** A band of light runs over a gem. */
export function glint(stone: Element, delay = 0) {
  const band = stone.querySelector(".gem-glint");
  if (!band) return;
  const { width } = (stone as SVGSVGElement).viewBox.baseVal;
  move(band, [{ translate: `${-width}px 0`, opacity: 0.75 }, { translate: `${width}px 0`, opacity: 0.75 }], 620, { easing: "cubic-bezier(.4,.1,.5,.9)", delay });
  twinkle(stone, delay + 260);
}

/** A newly drawn look settles into place. */
export function settle(stone: Element) {
  move(stone.querySelector(".stone-body")!, SETTLE, 300, { easing: "linear" });
  glint(stone, 80);
}
