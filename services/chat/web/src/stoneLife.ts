import type { BotView } from "../../src/clientwire";

/** `making`: asleep while its computer is set up. `awake`: blinks, and hops when it wakes from `making`. */
export type StoneLife = "making" | "awake";

/** How a bot's stone behaves. That a ready bot's computer sleeps is never shown: the owner need not know of it. */
export function stoneLife({ state }: BotView): StoneLife | undefined {
  if (state === "making") return "making";
  return state === "ready" ? "awake" : undefined;
}
