import type { BotView, Need } from "../../src/clientwire";
import { type State, liveTurn, openTabs, runningCount } from "./store";

export interface BotStatus {
  kind: "needs" | "working" | "quiet";
  line: string;
}

const NEEDS: Record<Need["kind"], string> = {
  question: "Has a question",
  approval: "Needs your OK",
  connection: "Needs a connection",
  review: "Ready for review",
  notice: "Has a message for you",
  error: "Run failed",
  native: "Needs you in the terminal",
};

/** What the owner should know of a bot without opening it, the most urgent first; null when nothing. */
export function botStatus(state: State, bot: BotView): BotStatus | null {
  if (bot.state === "making") return { kind: "working", line: "Setting up…" };
  if (bot.state === "deleting") return { kind: "quiet", line: "Deleting…" };
  if (bot.state === "failed") return { kind: "needs", line: "Setup failed" };

  const [need, ...others] = state.needs.filter((n) => n.bot === bot.id);
  if (need) return { kind: "needs", line: others.length ? `${others.length + 1} things need you` : NEEDS[need.kind] };

  const tabs = openTabs(state, bot.id);
  const running = runningCount(state, bot.id);
  if (running || tabs.some((t) => liveTurn(state, t.id) !== null)) {
    if (!bot.online && bot.paused) return { kind: "quiet", line: "Paused" };
    if (!bot.online && bot.waiting !== undefined) return { kind: "working", line: "Waiting…" };
    if (!bot.online && bot.unreachable) return { kind: "quiet", line: "Can’t reach it" };
    return { kind: "working", line: running > 1 ? `${running} sessions working…` : "Working…" };
  }
  return null;
}
