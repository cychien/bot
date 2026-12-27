import { useState } from "react";
import type { BotView } from "../../src/clientwire";
import { LOST_AFTER_MS, startsAgain } from "./progress";
import { useLasting } from "./ui/motion";

/** Whether a bot's link was cut and stays down. */
export function useLinkLost(bot: BotView): boolean {
  const [starting, setStarting] = useState(false);
  const starts = startsAgain(starting, bot);
  if (starts !== starting) setStarting(starts);
  return useLasting(!bot.online && !starts, LOST_AFTER_MS);
}
