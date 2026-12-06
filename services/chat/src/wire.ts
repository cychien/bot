// The protocol between the Desk (chat's Durable Object) and a box daemon (box/) on a project Sprite, over one WebSocket
// the box dials. This file imports nothing and holds the only definition of every frame and its validation: box/
// imports it by relative path (as the relay imports the gateway's contract), so a frame changed on one side fails the
// other's typecheck, and both sides parse what they receive with the same function.
//
// Delivery: the Desk is the durable queue of turns until the box answers `accepted`; the box is the durable record of a
// turn after that (its journal). The box numbers every durable frame (`seq`) and resends what the Desk has not acked
// after a reconnect; the Desk applies frames idempotently (turn states only move forward), so a resent frame is a no-op.

export const WIRE_VERSION = 1;

/** A Claude Code session id: the UUID the Desk chose when the session started, passed to `--session-id`. */
export type SessionId = string;

/** A turn id, stable across Telegram's webhook retries: `tg:<chat>:<update_id>`, `cron:<schedule>:<fireAt>` for a
 * schedule's run, or `notice:<ticket or grant id>` for a turn the Desk adds when an approval is decided while the
 * session sits idle. */
export type TurnId = string;

/** Where a turn runs on the box's one project. `fresh` starts the session (`--session-id`); otherwise it resumes
 * (`--resume`), which needs the session's transcript on this Sprite's disk: a session never leaves its Sprite. */
export interface SessionRef {
  id: SessionId;
  fresh: boolean;
}

export type DeskFrame =
  /** One owner message for one session. The box injects turns of a session one at a time, in the order received. */
  | { t: "turn"; turn: TurnId; session: SessionRef; text: string }
  /** Stop the session's running turn now (the owner's /stop): its process is ended; the transcript stays resumable. */
  | { t: "stop"; session: SessionId }
  /** Durable frames up to `seq` arrived; the box may forget them. */
  | { t: "ack"; seq: number }
  /** The answer to `hello`: the Desk's view of the plan's usage limit, so a box does not start turns into it. */
  | { t: "welcome"; limitedUntil: number | null };

/** One step of visible progress, for the status message. Names and short summaries only, never file contents. */
export type Step = { kind: "text"; text: string } | { kind: "tool"; name: string; summary: string };

export type Outcome =
  | { kind: "done" }
  | { kind: "error"; message: string }
  /** Ended by the owner's /stop. */
  | { kind: "stopped" }
  /** The box restarted or the process died mid-turn. Not retried by anyone: the turn may have had effects. */
  | { kind: "interrupted" }
  /** Claude Code refused the session because it is open elsewhere on this Sprite (the owner's terminal). */
  | { kind: "in-terminal" }
  /** The subscription's usage limit; `until` when Claude Code said when it resets. */
  | { kind: "limited"; until: number | null };

/** One turn's model usage, from Claude Code's stream-json `result`: the difference from the process's previous result,
 * because a resumed process reports totals that include earlier turns. Dollars are Claude Code's own API-price
 * estimate; under a subscription nothing is billed per token. */
export interface TurnUsage {
  apiEquivalentUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  durationMs: number;
}

export type BoxFrame =
  /** First frame on every connection. `sprite` is the Sprite this box runs on and `url` its own HTTP URL, which the
   * Desk stores to wake it; `hot` lists sessions with a live process (a turn to them starts without a spawn). */
  | { t: "hello"; v: number; sprite: string; url: string; hot: SessionId[] }
  | { t: "accepted"; seq: number; turn: TurnId }
  /** Claude Code took the turn: it echoed the message back (`--replay-user-messages`). The owner's "it started" signal. */
  | { t: "started"; seq: number; turn: TurnId; session: SessionId; at: number }
  /** Not durable: lost on a dropped link, superseded by the next one. */
  | { t: "progress"; turn: TurnId; steps: Step[] }
  | { t: "finished"; seq: number; turn: TurnId; outcome: Outcome; reply: string; usage: TurnUsage | null; at: number }
  /** The box closes the link on purpose (its hold policy), so the Desk rings the doorbell next time instead of waiting. */
  | { t: "leaving" };

export type DurableBoxFrame = Extract<BoxFrame, { seq: number }>;

/** Parse a frame the Desk sent, or null for anything that is not one. The box trusts nothing it did not parse here. */
export function parseDeskFrame(data: string): DeskFrame | null {
  // JSON.parse in try; switch on t; check every field's type (turn and session ids are strings of bounded length);
  // anything else -> null
  throw new Error("not implemented");
}

/** Parse a frame a box sent, or null. Text and summaries are cut to the Telegram message limit here, once. */
export function parseBoxFrame(data: string): BoxFrame | null {
  throw new Error("not implemented");
}
