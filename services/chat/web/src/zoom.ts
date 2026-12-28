import type { Box } from "./previewMotion";

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** How a picture is drawn: moved from its own place, and `scale` times as large from its top left corner on. */
export interface View extends Point {
  readonly scale: number;
}

type Size = Pick<Box, "width" | "height">;

export const WHOLE: View = { x: 0, y: 0, scale: 1 };

/** How much of its way a finger still moves a picture that is past its edges or its limits. */
const GIVES = 0.4;

const between = (least: number, value: number, most: number) => Math.min(most, Math.max(least, value));

/** The same picture `scale` times as large, where what is under `at` stays under it. */
export function scaled(view: View, box: Box, scale: number, at: Point): View {
  const by = scale / view.scale;
  const along = (axis: "x" | "y") => at[axis] - box[axis] - (at[axis] - box[axis] - view[axis]) * by;
  return { x: along("x"), y: along("y"), scale };
}

/** Two fingers that were around `from` are now around `to`, `ratio` times as far apart. */
export function pinched(view: View, box: Box, most: number, ratio: number, from: Point, to: Point): View {
  const free = view.scale * ratio;
  const next = scaled(view, box, free < 1 || free > most ? view.scale * ratio ** GIVES : free, from);
  return { ...next, x: next.x + to.x - from.x, y: next.y + to.y - from.y };
}

export function dragged(view: View, box: Box, screen: Size, by: Point): View {
  const free = { ...view, x: view.x + by.x, y: view.y + by.y };
  const near = settled(free, box, screen);
  const along = (axis: "x" | "y") => ((free[axis] - near[axis]) * by[axis] > 0 ? view[axis] + by[axis] * GIVES : free[axis]);
  return { ...view, x: along("x"), y: along("y") };
}

/** The nearest view that fills the screen as far as the picture can, and has it in the middle where it cannot. */
export function settled(view: View, box: Box, screen: Size): View {
  const along = (axis: "x" | "y", side: "width" | "height") => {
    const spare = screen[side] - box[side] * view.scale;
    return spare >= 0 ? spare / 2 - box[axis] : between(spare - box[axis], view[axis], -box[axis]);
  };
  return { x: along("x", "width"), y: along("y", "height"), scale: view.scale };
}

/** Where a view comes to rest that was let go of with the fingers around `at`. */
export function rested(view: View, box: Box, screen: Size, most: number, at: Point): View {
  return settled(scaled(view, box, between(1, view.scale, most), at), box, screen);
}

const LARGER = 4;
const DOUBLE_TAP = 2.5;

/** How large two taps make it: the screen is filled at least. */
export function closer(box: Box, screen: Size): number {
  return Math.max(DOUBLE_TAP, screen.width / box.width, screen.height / box.height);
}

/** How large it can become: as far as it has anything more to show. */
export function largest(box: Box, screen: Size, natural: Size): number {
  return Math.max(LARGER, closer(box, screen), natural.width / box.width);
}
