import { isTouch } from "./ui/media";

export const terminalFont = () => (isTouch() ? 14 : 13);

/** A terminal cell is about this big for each pixel of its font: the size a terminal asks to open at, before it can
 * measure. */
const CELL = { width: 0.6, height: 1.31 };

export function terminalSize(width: number, height: number): { cols: number; rows: number } {
  const font = terminalFont();
  return { cols: Math.max(20, Math.min(400, Math.floor(width / (CELL.width * font)))), rows: Math.max(8, Math.min(200, Math.floor(height / (CELL.height * font)))) };
}
