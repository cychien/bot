// A bot's machine as the Desk reports it to the gateway's pool. The Desk decides nothing about sleep: it gathers the
// facts only it has (turns in flight, what the box says it is doing, when a person last interacted) into one report,
// and the pool alone decides who stays awake, with its own settings.
import type { Generation, LivenessReport } from "../../gateway/src/machine";

/** The facts only the Desk has about one bot. */
export interface DeskFacts {
  /** Turns sent to the box and still in flight. */
  turns: number;
  /** A box that nobody can reach may still work on its turns. It gets a while to come back, which its account does not
   * pay for. */
  lost: boolean;
  /** What a person waits for from the machine: its screen, or a file. */
  asks: number;
  checks: number;
  /** The box's last `busy` frame while its link is open (`box` for a linked box that sends none); empty once closed. */
  box: readonly string[];
  /** The last time a person interacted with the bot. */
  interactedAt: number | null;
  /** When the bot last answered a person, while its machine is up and a device has it in front of one. */
  answeredAt: number | null;
  /** The bot's next scheduled work; none before automations. */
  workDueAt: number | null;
  freezable: boolean;
  /** The most compute time it may use in one go with nobody there, or null for any; absent for the pool's default. */
  aloneMs?: number | null;
}

export function busyReasons(facts: DeskFacts): string[] {
  const { turns, lost, asks, checks, box } = facts;
  return [...new Set([...(turns > 0 ? ["turn"] : []), ...(lost ? ["lost"] : []), ...(asks > 0 ? ["ask"] : []), ...(checks > 0 ? ["check"] : []), ...box])].sort();
}

/** The report for the pool, or null when it would tell the pool nothing new for this generation. */
export function livenessReport(facts: DeskFacts, generation: Generation, last: LivenessReport | null): LivenessReport | null {
  const busy = busyReasons(facts);
  if (
    last !== null &&
    last.generation === generation &&
    last.interactedAt === facts.interactedAt &&
    (last.answeredAt ?? null) === facts.answeredAt &&
    last.workDueAt === facts.workDueAt &&
    last.aloneMs === facts.aloneMs &&
    last.busy.length === busy.length &&
    last.busy.every((b, i) => b === busy[i])
  ) {
    return null;
  }
  return { generation, seq: (last?.seq ?? 0) + 1, busy, interactedAt: facts.interactedAt, answeredAt: facts.answeredAt, workDueAt: facts.workDueAt, ...(facts.freezable ? { freezable: true } : {}), ...(facts.aloneMs !== undefined && { aloneMs: facts.aloneMs }) };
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
