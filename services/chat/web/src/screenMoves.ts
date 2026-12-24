// What a finger and typed text come to for the mouse and keyboard of a bot's screen, and the size that fits a device.
import type { ScreenSize } from "../../src/wire";

/** The narrowest a page still looks right in Chrome, whose window gets no narrower than this. */
const TOUCH_WIDTH = 500;
const POINTER_WIDTH = 1024;
const [LEAST, MOST] = [320, 3840];
/** As many as a 15-inch laptop has. More take the bot's machine too long to draw and to send. */
const MOST_PIXELS = 2880 * 1800;
/** From here on a device counts as dense. */
const DENSE = 1.5;

/** Where the screen is shown, in the page's pixels. */
export interface Box {
  width: number;
  height: number;
}

/** The size to give the bot's screen so that it fills `box` on a device this dense, and stays readable. */
export function fitting(box: Box, touch: boolean, density: number): ScreenSize | null {
  if (box.width < 1 || box.height < 1) return null;
  const scale = density >= DENSE ? 2 : 1;
  const wanted = Math.max(box.width, touch ? TOUCH_WIDTH : POINTER_WIDTH);
  const tall = box.height / box.width;
  const width = Math.min(wanted, Math.sqrt(MOST_PIXELS / tall) / scale);
  const side = (n: number) => Math.min(MOST / scale, Math.max(LEAST, Math.round(n)));
  return { width: side(width), height: side(width * tall), scale };
}

export interface Point {
  x: number;
  y: number;
}

/** What a finger comes to, for the pointer on the screen. */
export type Move = { do: "move" | "down" | "up"; at: Point } | { do: "wheel"; at: Point; by: number };

/** How far a finger drifts and still taps, and how long it stays before it holds what is under it. */
const TAP_PX = 10;
export const HOLD_MS = 400;

/**
 * One finger: a tap clicks, moving up or down scrolls, and moving sideways drags, as sliders want. A finger that stays
 * put holds the button, to drag any way or to select.
 */
export class Finger {
  private mode: "waiting" | "scrolling" | "dragging" = "waiting";
  private last: Point;

  constructor(private readonly start: Point) {
    this.last = start;
  }

  to(at: Point): Move[] {
    const [dx, dy] = [at.x - this.start.x, at.y - this.start.y];
    const moves: Move[] = [];
    if (this.mode === "waiting") {
      if (Math.hypot(dx, dy) < TAP_PX) return [];
      if (Math.abs(dy) > Math.abs(dx)) this.mode = "scrolling";
      else moves.push(...this.grab());
    }
    if (this.mode === "scrolling") moves.push({ do: "wheel", at: this.start, by: this.last.y - at.y });
    else moves.push({ do: "move", at });
    this.last = at;
    return moves;
  }

  /** It stayed put for `HOLD_MS`. */
  hold(): Move[] {
    return this.mode === "waiting" ? this.grab() : [];
  }

  lift(): Move[] {
    if (this.mode === "scrolling") return [];
    if (this.mode === "dragging") return [{ do: "up", at: this.last }];
    return [{ do: "move", at: this.start }, { do: "down", at: this.start }, { do: "up", at: this.start }];
  }

  /** Another finger came: it was no tap after all. */
  leave(): Move[] {
    return this.mode === "dragging" ? [{ do: "up", at: this.last }] : [];
  }

  private grab(): Move[] {
    this.mode = "dragging";
    return [{ do: "move", at: this.start }, { do: "down", at: this.start }];
  }
}

const RETURN = 0xff0d;
const KEYS_LIMIT = 64;

/** What typing `text` takes: keys, as their X keysyms, or the text itself where no key stands for it or it is long. */
export function typing(text: string): { keys: number[] } | { text: string } {
  const lines = text.replace(/\r\n?/g, "\n");
  if (lines === "\n") return { keys: [RETURN] };
  return /^[ -~]*$/.test(lines) && lines.length <= KEYS_LIMIT ? { keys: [...lines].map((key) => key.charCodeAt(0)) } : { text: lines };
}
