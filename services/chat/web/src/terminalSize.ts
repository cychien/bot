/** A terminal cell is about this big at the terminal view's font size: the size a terminal asks to open at, before it
 * can measure. */
const CELL = { width: 7.8, height: 17 };

export function terminalSize(width: number, height: number): { cols: number; rows: number } {
  return { cols: Math.max(20, Math.min(400, Math.floor(width / CELL.width))), rows: Math.max(8, Math.min(200, Math.floor(height / CELL.height))) };
}
