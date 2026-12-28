export const ASKS_MS = 4_000;
const DOUBLE_TAP_MS = 350;

/** A tap this soon after the button changed was meant for what it was before, as the second of a double tap on Send. */
export function stopTap(asking: boolean, sinceChange: number): "ignore" | "ask" | "stop" {
  if (sinceChange < DOUBLE_TAP_MS) return "ignore";
  return asking ? "stop" : "ask";
}
