// A bot's machine as the Desk reports it to the gateway's pool. The Desk decides nothing about sleep: it gathers the
// facts only it has (turns in flight, what the box says it is doing, when a person last interacted) into one report,
// and the pool alone decides who stays awake, with its own settings.
import type { Generation, LivenessReport } from "../../gateway/src/machine";

/** How often a device's `active` frame may move a bot's last interaction; the pool's watch window is minutes. */
export const ACTIVE_EVERY_MS = 60_000;

/** The facts only the Desk has about one bot. */
export interface DeskFacts {
  /** Turns of the bot queued, sent, or running. */
  turns: number;
  /** The box's last `busy` frame while its link is open (`box` for a linked box that sends none); empty once closed. */
  box: readonly string[];
  /** The last time a person interacted with the bot. */
  interactedAt: number | null;
  /** The bot's next scheduled work; none before automations. */
  workDueAt: number | null;
}

export function busyReasons(facts: DeskFacts): string[] {
  return [...new Set([...(facts.turns > 0 ? ["turn"] : []), ...facts.box])].sort();
}

/** The report for the pool, or null when it would tell the pool nothing new for this generation. */
export function livenessReport(facts: DeskFacts, generation: Generation, last: LivenessReport | null): LivenessReport | null {
  const busy = busyReasons(facts);
  if (
    last !== null &&
    last.generation === generation &&
    last.interactedAt === facts.interactedAt &&
    last.workDueAt === facts.workDueAt &&
    last.busy.length === busy.length &&
    last.busy.every((b, i) => b === busy[i])
  ) {
    return null;
  }
  return { generation, seq: (last?.seq ?? 0) + 1, busy, interactedAt: facts.interactedAt, workDueAt: facts.workDueAt };
}

/** The pool's question before it suspends the bot: still idle as last reported, for the generation it means? Fenced
 * then, so the Desk sends nothing more to this awake stretch. Busy when work or an interaction arrived since, or when
 * the pool asks about an earlier generation than the Desk's. */
export function confirmIdle(facts: DeskFacts, asked: Generation, generation: Generation | null, last: LivenessReport | null): "fenced" | "busy" {
  if (generation !== null && asked < generation) return "busy";
  if (busyReasons(facts).length > 0) return "busy";
  if (facts.interactedAt !== null && (last === null || last.interactedAt === null || facts.interactedAt > last.interactedAt)) return "busy";
  return "fenced";
}

/** A new interaction never moves the last one back. */
export function interacted(previous: number | null, now: number): number {
  return previous === null ? now : Math.max(previous, now);
}
