import type { BotView } from "../../src/clientwire";

import type { BotStatus } from "./botStatus";

/** `making`: asleep while its computer is set up. `working`: its eyes go over its work. `asking`: turns to the owner. */
export type StoneLife = "making" | "awake" | "working" | "asking";

/** How a bot's stone behaves. That a ready bot's computer sleeps is never shown: the owner need not know of it. */
export function stoneLife({ state }: BotView, status?: BotStatus["kind"]): StoneLife | undefined {
  if (state === "making") return "making";
  if (state !== "ready") return undefined;
  return status === "working" ? "working" : status === "needs" ? "asking" : "awake";
}
