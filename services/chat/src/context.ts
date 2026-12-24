// A conversation's context across harnesses (A4). The Desk's own message log is the conversation, in the order the
// harnesses consumed it, not the order messages were typed:
//
//   context position   a message gets the session's next `context_seq` when a harness consumed it: the box accepted
//                      the turn that carried it, or a harness wrote it. An owner message still queued has none, so it
//                      can never leak into another turn's handoff ahead of its own turn.
//   through            each harness's native session of the conversation has consumed the log through this position.
//                      It moves only across consumed inputs, and never past a position it did not consume.
//   result             a run beside the conversation wrote it here, so no harness of the conversation knows it. It gets
//                      its position as the next turn goes out, whose handoff then brings it.
//
// Switching harness is then one question: what has the target not consumed? Nothing is converted between harness
// formats, and switching back costs only the difference. Every rule here is pure; desk.ts applies what they return.
import { type BackfillMessage, DEFAULT_MODEL, type Handoff, type HandoffMessage, type HarnessId, type ModelOption, cut } from "./wire";

/** One row of `harness_sessions`. */
export interface HarnessSession {
  session: string;
  harness: HarnessId;
  /** Rises when this harness's native session is replaced (the box asked for a `reseed`). */
  generation: number;
  contextVersion?: number;
  /** The last context position this native session consumed. */
  through: number;
  openedAt: number;
}

/** A consumed message of the Desk's log as a handoff reads it. */
export interface LogMessage {
  contextSeq: number;
  role: "owner" | "bot";
  text: string;
  at: number;
  via: HarnessId | null;
  /** A routine's run that went on beside this conversation wrote it. */
  result?: boolean;
}

/** How many of a conversation's newest messages a seed is read from. */
export const SEED_MESSAGES = 200;
/** However often a routine reports, its chat's context grows by no more than this between two of the owner's messages. */
export const RESULTS_CARRIED = 5;
export const RESULT_CHARS = 4_000;
export const CONTEXT_VERSION = 1;

/** What the next turn on a harness carries, and the last position it covers (stored on the turn).
 *
 *   held is null and the log has messages, or the box asked to reseed -> seed
 *   held, and the log has messages after held.through                 -> delta
 *   otherwise                                                         -> null, the common case
 *
 * `log` is the session's consumed messages after `held.through`, or its newest SEED_MESSAGES when held is null, oldest
 * first. Whole messages, the newest kept, within `budget` characters and RESULTS_CARRIED results; `omitted` counts the
 * rest. The newest message is kept even alone over the budget, cut to it. */
export function prepareTurn(held: HarnessSession | null, log: readonly LogMessage[], budget: number, reseed = false): { handoff: Handoff | null; through: number } {
  const seed = held === null || reseed;
  const unseen = seed ? log : log.filter((m) => m.contextSeq > held.through);
  const through = unseen.at(-1)?.contextSeq ?? (seed ? 0 : held.through);
  if (unseen.length === 0 && !reseed) return { handoff: null, through };
  const kept: HandoffMessage[] = [];
  let left = budget;
  let results = 0;
  let truncated = false;
  for (let i = unseen.length - 1; i >= 0; i--) {
    const m = unseen[i]!;
    if (m.result && ++results > RESULTS_CARRIED) continue;
    const text = m.result && m.text.length > RESULT_CHARS ? `${cut(m.text, RESULT_CHARS)} (bucky.read_conversation has the rest)` : m.text;
    if (text.length > left) {
      if (kept.length === 0) {
        truncated = true;
        kept.push({ ...handoffMessage(m), text: text.slice(0, budget).replace(/[\uD800-\uDBFF]$/, "") });
      }
      break;
    }
    kept.push({ ...handoffMessage(m), text });
    left -= text.length;
  }
  kept.reverse();
  const omitted = through - (seed ? 0 : held.through) - kept.length;
  return { handoff: { kind: seed ? "seed" : "delta", messages: kept, omitted, ...(truncated ? { truncated: true } : {}) }, through };
}

export function handoffMessage(m: LogMessage): HandoffMessage {
  return { role: m.role, text: m.text, at: m.at, via: m.via };
}

/** The box accepted a turn on `harness`: its owner message (when it has one) gets the next position, and the harness
 * has consumed the handoff and then that message. When a position was given after the handoff was read (a reply the
 * previous harness wrote while it closed), the harness did not see it: its `through` stops at the handoff, so its next
 * turn carries what it missed. */
export function accepted(contextSeq: number, held: HarnessSession | null, turn: { session: string; harness: HarnessId; handoffThrough: number; hasMessage: boolean }, now: number):
  { messageSeq: number | null; contextSeq: number; harness: HarnessSession } {
  const messageSeq = turn.hasMessage ? contextSeq + 1 : null;
  const missed = contextSeq > turn.handoffThrough;
  const through = missed ? Math.max(held?.through ?? 0, turn.handoffThrough) : (messageSeq ?? turn.handoffThrough);
  return {
    messageSeq,
    contextSeq: messageSeq ?? contextSeq,
    harness: { ...(held ?? { session: turn.session, harness: turn.harness, generation: 1, openedAt: now }), through },
  };
}

/** A harness wrote a message (a turn's reply, or one it said by itself): it gets the next position, and the writing
 * harness's `through` moves to it, since that harness has it in its own transcript, unless the harness had missed
 * something before it. */
export function wrote(contextSeq: number, held: HarnessSession | null, session: string, harness: HarnessId, now: number): { messageSeq: number; harness: HarnessSession } {
  const messageSeq = contextSeq + 1;
  const current = (held?.through ?? 0) >= contextSeq;
  return {
    messageSeq,
    harness: { ...(held ?? { session, harness, generation: 1, openedAt: now }), through: current ? messageSeq : (held?.through ?? 0) },
  };
}

/** What picking `target` for a conversation on `current` does.
 *
 *   same harness     -> choice      only the model or effort changes
 *   a turn running   -> after-turn  the conversation moves once the turn finishes
 *   otherwise        -> switch      the conversation moves now, and the box starts the target while the owner types */
export type SwitchPlan = { kind: "choice" } | { kind: "switch" } | { kind: "after-turn" };

export function planSwitch(current: HarnessId, target: HarnessId, running: boolean): SwitchPlan {
  if (current === target) return { kind: "choice" };
  return running ? { kind: "after-turn" } : { kind: "switch" };
}

/** Who may write a conversation's native session: the chat (turns from the Desk), or the owner's terminal. */
export type { Writer } from "./model";

/** A model's name with case, punctuation, and Claude's prefix gone, so "Sonnet 5.5" and "claude-sonnet-5-5" agree. */
const bare = (name: string): string => name.toLowerCase().replace(/^claude-/, "").replace(/[^a-z0-9]/g, "");

/** What an option is called: the start of a description that names it ("Opus 5.5 · …"), else its listed name. */
const called = (o: ModelOption): string => bare(o.description.includes(" · ") ? o.description.split(" · ")[0]! : o.name);

/** The option the owner's terminal went to, given how the TUI named it, when it is not what `current` already shows:
 * null when it is, or when no option of `options` is that model. No pick shows the default option, or the first. */
export function switchedTo(options: readonly ModelOption[], seen: string, current: string | null): string | null {
  const want = bare(seen);
  const is = (o: ModelOption) => o.value === seen || bare(o.value) === want || called(o) === want;
  const shown = options.find((o) => o.value === (current ?? DEFAULT_MODEL)) ?? (current === null ? options[0] : undefined);
  if (shown && is(shown)) return null;
  return options.find((o) => o.value !== DEFAULT_MODEL && is(o))?.value ?? null;
}

/** Whether a conversation may open in a terminal now. One writer at a time: a turn running or waiting keeps it in the
 * chat, and a conversation no harness ran yet has no session to open.
 *
 *   never ran              -> refuse
 *   a turn running/waiting -> refuse
 *   otherwise              -> take, at the next writer epoch */
export type TerminalPlan = { kind: "take"; writerEpoch: number } | { kind: "refuse"; reason: string };

export function takeForTerminal(session: { fresh: boolean; writerEpoch: number }, turns: { running: boolean; waiting: boolean }, standalone = false): TerminalPlan {
  if (session.fresh && !standalone) return { kind: "refuse", reason: "This conversation has not started yet. Send it a message first, then open it in a terminal." };
  if (turns.running || turns.waiting) return { kind: "refuse", reason: "A reply is still on its way. Open the terminal once it is done." };
  return { kind: "take", writerEpoch: session.writerEpoch + 1 };
}

/** What the Desk does with one backfill page, given where this epoch's backfill stands.
 *
 *   another epoch                         -> stale      ack and drop it
 *   the page the Desk last committed      -> duplicate  ack (its commit already happened)
 *   a page that does not follow the last  -> resend     from the Desk's cursor
 *   otherwise                             -> commit     the messages it has not seen, then move the cursor
 * The first page of an epoch follows nothing: the box knows where the terminal started. */
export type PageVerdict =
  | { kind: "stale" }
  | { kind: "duplicate" }
  | { kind: "resend"; after: string | null }
  | { kind: "commit"; messages: BackfillMessage[]; cursor: string | null; done: boolean };

export interface BackfillState {
  writerEpoch: number;
  /** A page of this epoch was committed: `cursor` is where it ended. */
  paged: boolean;
  cursor: string | null;
  done: boolean;
}

export function commitPage(state: BackfillState, page: { writerEpoch: number; after: string | null; cursor: string | null; more: boolean; messages: readonly BackfillMessage[] }, known: ReadonlySet<string>): PageVerdict {
  if (page.writerEpoch !== state.writerEpoch || state.done) return { kind: "stale" };
  if (state.paged && page.after !== state.cursor) return page.cursor === state.cursor ? { kind: "duplicate" } : { kind: "resend", after: state.cursor };
  return { kind: "commit", messages: page.messages.filter((m) => !known.has(m.id)), cursor: page.cursor, done: !page.more };
}
