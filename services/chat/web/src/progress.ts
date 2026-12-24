import type { BotView } from "../../src/clientwire";
import { RUNNING_TABS } from "../../src/model";
import { type Live, taken } from "./store";

export interface Progress {
  status: string;
  /** Why nothing goes on, so nothing on screen moves either. */
  halted?: "paused" | "unreachable" | "reconnecting" | "busy" | "offline";
}

export interface Down {
  /** This device's own link. */
  offline: boolean;
  /** The bot's machine's link. */
  lost: boolean;
}

/** How long a bot's link may be down before the page says so: one that is back by then was never missed. */
export const LOST_AFTER_MS = 3_000;

/** What the row of an unfinished turn says: what the bot does, or else what it waits for. */
export function progressOf(bot: BotView, { turn, steps }: Pick<Live, "turn" | "steps">, running: number, writing: boolean, { offline, lost }: Down): Progress {
  if (offline) return { status: taken(turn) ? `You’re offline. ${bot.name} keeps working` : "You’re offline", halted: "offline" };
  const unreachable = !bot.online && bot.unreachable && bot.waiting === undefined;
  if (turn.stopping) return bot.online ? { status: "Stopping" } : { status: `Stopping once ${bot.name} is back`, halted: unreachable ? "unreachable" : "reconnecting" };
  if (unreachable) return { status: `Waiting for ${bot.name}`, halted: "unreachable" };
  if (taken(turn)) {
    if (lost || turn.stalled === "unreachable") return { status: "Reconnecting", halted: "reconnecting" };
    if (turn.stalled === "busy") return { status: "The model is busy, trying again", halted: "busy" };
  }
  if (writing) return { status: "Writing" };
  if (steps.length) return { status: "Working" };
  if (turn.state === "queued") {
    if (bot.paused && !bot.online) return { status: "Paused", halted: "paused" };
    if (running >= RUNNING_TABS) return { status: `Waiting for ${running} running sessions` };
  }
  if (bot.online || bot.waiting === undefined || turn.state === "started") return { status: "Thinking" };
  return { status: bot.waiting === 1 ? "Waiting for your other bot" : `Waiting for ${bot.waiting} other bots` };
}
