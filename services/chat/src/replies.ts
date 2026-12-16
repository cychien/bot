// A run set off by an event answers in that event's thread: the Desk mirrors the turn itself (start, deltas, finish)
// through one `outbox` row per turn, so a restart or a failed post loses nothing. Pure; desk.ts applies it.
import type { ReplyHandle, ReplyTarget } from "../../gateway/src/connector";

export interface Outbox {
  turn: string;
  bot: string;
  target: ReplyTarget;
  /** The reply as the turn has it now. */
  text: string;
  /** What the thread shows now; null before the first post. */
  posted: string | null;
  handle: ReplyHandle | null;
  state: "pending" | "final" | "settled";
  tries: number;
  due: number;
  /** When the thread last changed, for the update rate. */
  postedAt: number | null;
}

/** Slack allows about one edit per second per message. */
export const UPDATE_EVERY_MS = 1_000;
export const MAX_TRIES = 8;
export const WORKING_TEXT = "Working on it…";
export const NO_ANSWER_TEXT = "I stopped before I could answer. My owner can see why in Bucky.";

/** The row after its turn started, wrote more, or finished. A finished row is never moved back. */
export function replyChanged(row: Outbox | null, turn: { id: string; bot: string; target: ReplyTarget }, text: string, finished: boolean, now: number): Outbox {
  const base: Outbox = row ?? { turn: turn.id, bot: turn.bot, target: turn.target, text: "", posted: null, handle: null, state: "pending", tries: 0, due: now, postedAt: null };
  if (base.state !== "pending") return base;
  if (finished) return { ...base, text: text.trim() || NO_ANSWER_TEXT, state: "final", tries: 0, due: now };
  const next = text.trim() || base.text || WORKING_TEXT;
  return { ...base, text: next, due: base.postedAt === null ? now : Math.max(now, base.postedAt + UPDATE_EVERY_MS) };
}

/** The post to make now, or null: `start` when nothing was posted, `update` when the text moved on, `final` once the
 * turn finished. */
export function nextPost(row: Outbox, now: number): { phase: "start" | "update" | "final"; text: string } | null {
  if (row.state === "settled" || row.due > now) return null;
  if (row.handle === null) return { phase: row.state === "final" ? "final" : "start", text: row.text };
  if (row.state === "final") return { phase: "final", text: row.text };
  return row.posted === row.text ? null : { phase: "update", text: row.text };
}

/** The row after the gateway answered a post. On failure it backs off; the final post gives up after MAX_TRIES, while
 * a run still writing keeps trying, since its final post gets tries of its own. */
export function posted(row: Outbox, sent: { phase: "start" | "update" | "final"; text: string }, answer: { handle: ReplyHandle } | { error: string }, now: number): Outbox {
  if ("error" in answer) {
    const tries = row.tries + 1;
    if (tries >= MAX_TRIES && row.state === "final") return { ...row, tries, state: "settled" };
    return { ...row, tries, due: now + Math.min(60_000, 1_000 * 2 ** Math.min(row.tries, 6)) };
  }
  const done = sent.phase === "final";
  const behind = !done && row.text !== sent.text;
  return {
    ...row,
    handle: answer.handle,
    posted: sent.text,
    postedAt: now,
    tries: 0,
    state: done ? "settled" : row.state,
    due: behind || row.state === "final" ? now + UPDATE_EVERY_MS : row.due,
  };
}
