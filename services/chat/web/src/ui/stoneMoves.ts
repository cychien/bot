import { move } from "./motion";

/** A stone's movements, for `linear` playback: each keyframe carries its own easing. Lengths are in the stone's units. */
export const SWAY: Keyframe[] = [
  { rotate: "0deg", easing: "ease-out" },
  { rotate: "2deg", offset: 0.25, easing: "ease-in-out" },
  { rotate: "-2deg", offset: 0.75, easing: "ease-in" },
  { rotate: "0deg" },
];

export const hop = (height: number): Keyframe[] => [
  { translate: "0 0", scale: "1 1", easing: "ease-out" },
  { translate: "0 0", scale: "1.05 .93", offset: 0.16, easing: "cubic-bezier(.2,.7,.4,1)" },
  { translate: `0 ${-height}px`, scale: ".97 1.04", offset: 0.46, easing: "cubic-bezier(.6,0,.8,.4)" },
  { translate: "0 0", scale: "1.04 .95", offset: 0.74, easing: "ease-out" },
  { translate: "0 0", scale: "1 1" },
];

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

/** A newly drawn look settles into place. */
export function settle(stone: Element) {
  move(stone.querySelector(".stone-body")!, SETTLE, 300, { easing: "linear" });
  twinkle(stone, 80);
}

const turn = (degrees: number[]): Keyframe[] => degrees.map((deg) => ({ rotate: `${deg}deg`, easing: "ease-in-out" }));

export const WIGGLE = turn([0, -5, 5, -4, 3, 0]);

export const SHAKE: Keyframe[] = [0, -3, 3, -2, 1, 0].map((x) => ({ translate: `${x}px 0`, easing: "ease-in-out" }));

export const tilt = (degrees: number): Keyframe[] => [
  { rotate: "0deg", easing: "cubic-bezier(.23,1,.32,1)" },
  { rotate: `${degrees}deg`, offset: 0.25 },
  { rotate: `${degrees}deg`, offset: 0.8, easing: "ease-in-out" },
  { rotate: "0deg" },
];
