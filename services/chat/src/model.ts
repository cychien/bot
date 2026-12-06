// The Desk's domain: conversations, the Claude Code sessions they map to, the turns sent to boxes, and the rules that
// move them. Every rule is a pure function here, so routing and delivery are tested without a Durable Object; desk.ts
// only loads rows, calls these, and stores what they return.
import type { DurableBoxFrame, Outcome, SessionId, Step, TurnId, TurnUsage } from "./wire";

/** A box that runs Claude Code for the chat, from the `BOXES` var. `machine` is the gateway token name the box connects
 * with. `doorbell` is the URL that wakes it: a Fly.io Sprite's own private URL, which wakes the Sprite on any request and
 * which the Desk reaches with SPRITES_TOKEN; null for a box that dials in by itself whenever it is up.
 *
 * `lane` groups boxes that serve the same kind of work: new sessions of a lane go only to that lane's boxes, so the
 * cron lane's box never runs an interactive session and a busy interactive lane never delays a scheduled run. `slots`
 * is how many sessions the box runs at once (a Sprite has 8 vCPUs; one Claude Code session with its tools needs about
 * one). Adding capacity to a lane is adding a box to it. */
export interface BoxSpec {
  name: string;
  machine: string;
  doorbell: string | null;
  lane: Lane;
  slots: number;
}

/** "main" for conversations, "cron" for scheduled runs; the owner may name more (one per project, say). */
export type Lane = string;

export const MAIN_LANE: Lane = "main";
export const CRON_LANE: Lane = "cron";

/** One Telegram message from the owner, already checked to be the owner's (telegram.ts). */
export interface Inbound {
  update: number;
  chat: number;
  /** The forum topic (`message_thread_id`), 0 outside topics. */
  topic: number;
  message: number;
  text: string;
  /** The bot message this one replies to, if any: replying to an older session's message resumes that session. */
  replyTo: number | null;
  at: number;
}

export type ThreadKey = string;

export const threadKey = (chat: number, topic: number): ThreadKey => `${chat}:${topic}`;

export type Command =
  | { kind: "new" }
  | { kind: "stop" }
  | { kind: "status" }
  | { kind: "usage" }
  | { kind: "workspace"; name: string | null }
  | { kind: "box"; name: string | null }
  | { kind: "cron"; command: ScheduleCommand };

/** `/cron add <5-field cron> <prompt>`, `/cron list`, `/cron rm <id>`. A schedule is the owner's standing prompt; what
 * the run does is Claude Code's, as for any message. */
export type ScheduleCommand =
  | { kind: "add"; cron: string; text: string }
  | { kind: "list" }
  | { kind: "remove"; id: string };

/** What the owner said: a command for the bot, or a prompt for Claude Code. Only the bot's own commands are taken;
 * any other text, including Claude Code's slash commands (`/auto ...`), goes to Claude Code verbatim. */
export type Said = { kind: "prompt"; text: string } | { kind: "command"; command: Command };

/** A conversation: one topic of the owner's private chat with the bot (Bot API 9.4 lets a bot use topics there), or
 * the chat itself. Each topic has its own current session, so several conversations run at once side by side, the
 * way several terminal tabs do; a scheduled run posts into its schedule's own topic. */
export interface Thread {
  key: ThreadKey;
  chat: number;
  topic: number;
  current: SessionId | null;
  workspace: string;
  lane: Lane;
  /** The box the owner pinned this conversation's new sessions to (/box), or null for the lane's choice. */
  box: string | null;
}

/** A Claude Code session. Pinned to one box for life: its transcript is on that box's disk, and `--resume` reads it
 * there. Its running state is not stored: it is derived from its turns. */
export interface Session {
  id: SessionId;
  thread: ThreadKey;
  box: string;
  workspace: string;
  createdAt: number;
  lastTurnAt: number;
  /** True until a box accepted a turn of it: the box starts it with `--session-id`, afterwards always `--resume`. */
  fresh: boolean;
}

/** queued: stored, not sent (box asleep or offline, or the plan's limit). sent: on the wire, not yet accepted. Then the
 * box's own states. Only ever moves right; `finished` is final. */
export type TurnState = "queued" | "sent" | "accepted" | "started" | "finished";

export const RANK: Readonly<Record<TurnState, number>> = { queued: 0, sent: 1, accepted: 2, started: 3, finished: 4 };

export interface Turn {
  id: TurnId;
  session: SessionId;
  thread: ThreadKey;
  text: string;
  state: TurnState;
  outcome: Outcome | null;
  reply: string | null;
  usage: TurnUsage | null;
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** What the chat shows of this turn now: the Telegram message ids the Desk has posted and the text each holds. The
   * Desk never composes a message imperatively; it derives `view(turn)` and makes the calls `paintSteps` lists. */
  shown: Shown;
  /** The last few steps, newest last, for the status message. */
  steps: readonly Step[];
}

/** One posted message per page, in order: index 0 is the status message, the reply pages follow. */
export interface Shown {
  reaction: string | null;
  pages: readonly { message: number; html: string }[];
}

/** Parse the owner's text. `/new`, `/stop`, `/status`, `/usage`, `/ws [name]`, `/box [name]` (with or without
 * `@<bot>`); everything else is a prompt. */
export function said(text: string): Said {
  throw new Error("not implemented");
}

/** Which session a prompt goes to:
 *  - a reply to a bot message that belongs to a session -> that session (even an older one: the owner picked it)
 *  - else the thread's current session -> continue it
 *  - else -> a new session on `box`, in the thread's workspace, which becomes current.
 * `/new` clears `current` before this runs, so the next prompt starts fresh. */
export type Plan = { kind: "continue"; session: Session } | { kind: "start"; session: Session };

export function plan(thread: Thread, repliedTo: Session | null, current: Session | null, box: BoxSpec, newId: SessionId, now: number): Plan {
  throw new Error("not implemented");
}

/** What the Desk knows of a box right now: whether its link is open, and how many of its sessions have a turn in
 * flight (derived from turns with `busy`, never stored). */
export interface BoxLoad {
  connected: boolean;
  running: number;
}

/** The box a new session goes to: the thread's pinned box if it is still configured; else, among the lane's boxes,
 * the connected one with the most free slots; else one with a doorbell (it wakes); else the lane's first box (the turn
 * queues until it connects). Sessions stay on the box that started them, so this runs once per session. null only
 * when the lane has no box. */
export function chooseBox(boxes: readonly BoxSpec[], lane: Lane, pinned: string | null, load: ReadonlyMap<string, BoxLoad>): BoxSpec | null {
  throw new Error("not implemented");
}

/** How a turn reaches its session's box right now. */
export type Reach =
  | { kind: "send" }
  /** Ring the doorbell, unless it rang less than RING_AGAIN_MS ago; the turn waits as `queued` for the box's hello. */
  | { kind: "ring"; url: string; ringAgain: boolean }
  /** No link and no doorbell: wait for the box to dial in. */
  | { kind: "wait" }
  /** Every slot of the box runs another session's turn: the turn waits as `queued` and goes when one finishes. The
   * owner sees it queued in its topic; other lanes are not affected. */
  | { kind: "full"; running: number; slots: number }
  /** The subscription's usage limit; retry at `until`. */
  | { kind: "limited"; until: number };

export const RING_AGAIN_MS = 15_000;

export function reach(box: BoxSpec, load: BoxLoad, rangAt: number | null, limitedUntil: number | null, now: number): Reach {
  // if limitedUntil !== null && limitedUntil > now -> limited
  // if load.connected && load.running >= box.slots -> full
  // if load.connected -> send
  // if box.doorbell -> ring, ringAgain = rangAt === null || now - rangAt >= RING_AGAIN_MS
  // else -> wait
  throw new Error("not implemented");
}

/** The turn after a durable frame from its box. Monotonic by RANK: a frame that would move a turn back or sideways (a
 * resend after a reconnect, `accepted` after `started`) returns the turn unchanged, so applying any frame twice is a
 * no-op. `finished` sets outcome, reply, usage, finishedAt. */
export function advance(turn: Turn, frame: DurableBoxFrame): Turn {
  throw new Error("not implemented");
}

/** Turns to send again when `box` says hello: every turn of its sessions still `sent` (the box may never have got it; it
 * dedupes by turn id if it did) and every `queued` one, oldest first, at most one in flight per session. */
export function resendOnHello(turns: readonly Turn[], sessionsOnBox: ReadonlySet<SessionId>): Turn[] {
  throw new Error("not implemented");
}

/** Whether a session has a turn the box has and has not finished. A session is busy iff this holds; nothing stores it. */
export function busy(turns: readonly Turn[]): boolean {
  return turns.some((t) => t.state !== "queued" && t.state !== "finished");
}

/** The usage-limit instant in a `limited` outcome, or a fallback an hour out when Claude Code gave none. */
export function limitedUntil(outcome: Outcome, now: number): number | null {
  throw new Error("not implemented");
}
