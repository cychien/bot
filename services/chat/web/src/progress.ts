import type { BotView } from "../../src/clientwire";
import { RUNNING_TABS } from "../../src/model";
import { type Live, taken } from "./store";
import { doing } from "./toolGroups";

export interface Progress {
  status: string;
  /** The status only says what three dots do, so it is for those who cannot see them. */
  quiet?: true;
  /** Why nothing goes on, so nothing on screen moves either. */
  halted?: "paused" | "alone" | "unreachable" | "reconnecting" | "busy" | "offline";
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
  const held = bot.online ? null : heldBy(bot);
  if (turn.stopping) return bot.online ? { status: "Stopping" } : { status: `Stopping once ${bot.name} is back`, halted: held?.halted ?? "reconnecting" };
  if (turn.retrying && !bot.online && (!held || held.halted === "unreachable")) return { status: `Trying to reach ${bot.name}`, halted: "reconnecting" };
  if (held) return held;
  if (taken(turn)) {
    if (lost || turn.stalled === "unreachable") return { status: "Reconnecting", halted: "reconnecting" };
    if (turn.stalled === "busy") return { status: "The model is busy, trying again", halted: "busy" };
  }
  if (writing) return { status: "Writing", quiet: true };
  const activity = doing(steps);
  if (activity) return { status: activity };
  if (turn.state === "queued" && running >= RUNNING_TABS) return { status: `Waiting for ${running} running sessions` };
  return { status: "Thinking", quiet: true };
}

/** Whether a bot waits for hours, for its owner, or for its turn. */
export function isHeld(bot: BotView): boolean {
  return bot.paused || bot.waiting !== undefined || bot.queued === true;
}

/** Whether an offline bot was held back and not cut off, from the moment it is held until it is back: once it may go on,
 * its machine starts like for any other message. */
export function startsAgain(before: boolean, bot: BotView): boolean {
  return !bot.online && (before || isHeld(bot));
}

/** What keeps an offline bot from its work, or null. */
function heldBy(bot: BotView): Progress | null {
  if (bot.alone) return { status: "Paused", halted: "alone" };
  if (bot.paused) return { status: "Out of compute hours", halted: "paused" };
  if (bot.waiting !== undefined) return { status: bot.waiting === 1 ? "Waiting for your other bot" : `Waiting for ${bot.waiting} other bots` };
  if (bot.queued) return { status: "Waiting for a free computer" };
  return bot.unreachable ? { status: `Waiting for ${bot.name}`, halted: "unreachable" } : null;
}
