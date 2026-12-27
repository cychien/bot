import type { BotView, Need } from "../../src/clientwire";
import { type State, liveTurn, openTabs, runningCount, taken } from "./store";

export interface BotStatus {
  kind: "needs" | "working" | "quiet";
  line: string;
}

const NEEDS: Record<Need["kind"], string> = {
  question: "Has a question",
  approval: "Needs your OK",
  connection: "Needs a connection",
  review: "Ready for review",
  blocked: "Waiting for you",
  native: "Needs you in the terminal",
};

/** What the owner should know of a bot without opening it, the most urgent first; null when nothing. `lost`: its
 * machine's link has been down for a while. */
export function botStatus(state: State, bot: BotView, lost: boolean): BotStatus | null {
  if (bot.state === "making") return halted(bot) ?? { kind: "working", line: "Setting up…" };
  if (bot.state === "deleting") return { kind: "quiet", line: "Deleting…" };
  if (bot.state === "failed") return { kind: "needs", line: "Setup failed" };

  const [need, ...others] = state.needs.filter((n) => n.bot === bot.id);
  if (need) return { kind: "needs", line: others.length ? `${others.length + 1} things need you` : needLine(need, bot) };

  const turns = openTabs(state, bot.id).flatMap((t) => liveTurn(state, t.id)?.turn ?? []);
  const running = runningCount(state, bot.id);
  if (running || turns.length) {
    const why = halted(bot);
    if (why) return why;
    const begun = turns.filter(taken);
    if (begun.length && (lost || begun.every((turn) => turn.stalled === "unreachable"))) return { kind: "quiet", line: "Reconnecting…" };
    return { kind: "working", line: running > 1 ? `${running} sessions working…` : "Working…" };
  }
  return null;
}

/** A bot whose machine cannot go on says why. */
function needLine({ kind }: Need, bot: BotView): string {
  const why = kind === "blocked" ? halted(bot) : null;
  return why?.kind === "quiet" ? why.line : NEEDS[kind];
}

/** Why its work does not go on, or null. */
function halted(bot: BotView): BotStatus | null {
  if (bot.online) return null;
  if (bot.alone) return { kind: "needs", line: "Paused, waiting for you" };
  if (bot.paused) return { kind: "quiet", line: "Out of compute hours" };
  if (bot.waiting !== undefined || bot.queued) return { kind: "working", line: "Waiting its turn…" };
  return bot.unreachable ? { kind: "quiet", line: "Can’t reach it" } : null;
}
