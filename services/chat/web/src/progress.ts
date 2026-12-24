import type { BotView } from "../../src/clientwire";
import { RUNNING_TABS } from "../../src/model";
import type { Live } from "./store";

export interface Progress {
  status: string;
  /** Why nothing goes on, so nothing on screen moves either. */
  halted?: "paused" | "unreachable";
}

/** What the row of an unfinished turn says: what the bot does, or else what it waits for. */
export function progressOf(bot: BotView, { turn, steps }: Pick<Live, "turn" | "steps">, running: number, writing: boolean): Progress {
  if (!bot.online && bot.unreachable && bot.waiting === undefined) return { status: `Waiting for ${bot.name}`, halted: "unreachable" };
  if (writing) return { status: "Writing" };
  if (steps.length) return { status: "Working" };
  if (turn.state === "queued") {
    if (bot.paused && !bot.online) return { status: "Paused", halted: "paused" };
    if (running >= RUNNING_TABS) return { status: `Waiting for ${running} running sessions` };
  }
  if (bot.online || bot.waiting === undefined || turn.state === "started") return { status: "Thinking" };
  return { status: bot.waiting === 1 ? "Waiting for your other bot" : `Waiting for ${bot.waiting} other bots` };
}
