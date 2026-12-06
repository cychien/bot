// What the owner reads, as pure functions from domain values to Telegram HTML. No I/O, so every message the bot can
// send is tested as a string.
import type { Notice, Spending } from "../../gateway/src/contract";
import type { UsageSummary } from "../../telemetry/src/contract";
import type { Project, Session, Shown, Turn } from "./model";

export const MESSAGE_LIMIT = 4096;
/** Telegram rate-limits edits; a status message is repainted at most this often, the latest state winning. */
export const REPAINT_MS = 1500;

/** What a turn should look like in the chat: a reaction on the owner's message and the pages under it. Page 0 is the
 * status message (statusLine while running, finishedLine once done); the reply pages (replyMessages) follow once the
 * turn finished, as new messages so the phone notifies. */
export interface View {
  reaction: "👀" | "⚙️" | "✅" | "⚠️" | null;
  pages: readonly string[];
}

export function view(turn: Turn, session: Session, now: number): View {
  throw new Error("not implemented");
}

/** One Telegram call that brings `shown` closer to `want`. */
export type PaintStep =
  | { act: "react"; emoji: string }
  /** The reply as it is written, streamed into the topic with sendMessageDraft (private chats, Bot API 9.3+): the
   * owner reads Claude Code's text as it comes, as in a terminal. The final reply is then posted as real pages. */
  | { act: "draft"; text: string }
  | { act: "post"; page: number; html: string }
  | { act: "edit"; page: number; message: number; html: string };

/** The calls that turn `shown` into `want`: the reaction first, then pages by index, posting the missing ones and
 * editing the changed ones. Empty when they match, so "repaint until empty" is the whole retry rule: a Telegram call
 * that failed or timed out is simply listed again on the next pass (an alarm, the next frame). Pages are never deleted.
 * A post whose answer was lost may show twice; that is the one duplicate this rule accepts. */
export function paintSteps(want: View, shown: Shown): PaintStep[] {
  throw new Error("not implemented");
}

/** `shown` after `step` succeeded, with the message id Telegram returned for a post. */
export function painted(shown: Shown, step: PaintStep, posted: number | null): Shown {
  throw new Error("not implemented");
}

/** The status message of a running turn: "⚙️ Working · 3f2a · 1m12s" and the last few steps. */
export function statusLine(turn: Turn, session: Session, now: number): string {
  throw new Error("not implemented");
}

/** The status message once the turn finished: outcome, duration, the turn's API-equivalent model cost and tokens. The
 * reply itself is a separate new message, because an edit does not notify the owner and a finished turn should. */
export function finishedLine(turn: Turn, session: Session): string {
  throw new Error("not implemented");
}

/** Claude Code's markdown reply as Telegram HTML, split at paragraph boundaries into messages of at most
 * MESSAGE_LIMIT characters. Code fences become <pre>; anything Telegram's HTML subset lacks is escaped text. */
export function replyMessages(markdown: string): string[] {
  throw new Error("not implemented");
}

/** The approval card for a ticket or grant notice: what, how much, and a button to the gateway's passkey page. The card
 * cannot approve anything itself; only the passkey on the gateway's own origin can. */
export function approvalCard(notice: Extract<Notice, { kind: "ticket" | "grant" }>): { html: string; button: { text: string; url: string } } {
  throw new Error("not implemented");
}

/** The card after its decision: "✅ approved" or "⛔ denied", button removed. */
export function decidedCard(notice: Extract<Notice, { kind: "decided" }>, original: string): string {
  throw new Error("not implemented");
}

/** "📴 brew-site's Sprite has not connected yet; provision it with services/sprites." / "⏳ usage limit until 14:00; this
 * runs then." A Sprite that is waking needs no line: the typing indicator covers it. */
export function waitingLine(project: Project, reason: "unprovisioned" | "limited", until: number | null): string {
  throw new Error("not implemented");
}

/** /usage: today's model usage (API-equivalent) and calls by operation from telemetry, then what the ledger charged and
 * the open grants from the gateway. */
export function usageReport(usage: UsageSummary, spending: Spending): string {
  throw new Error("not implemented");
}

/** /status: each project's Sprite (connected, asleep, unprovisioned), this project's current session, and its running
 * turn if any. */
export function statusReport(projects: readonly { project: Project; connected: boolean }[], session: Session | null, running: Turn | null): string {
  throw new Error("not implemented");
}
