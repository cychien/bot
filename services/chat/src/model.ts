// The Desk's domain: projects and their Sprites, the Claude Code sessions in each project's topic, the turns sent to
// boxes, and the rules that move them. Every rule is a pure function here, so routing and delivery are tested without a
// Durable Object; desk.ts only loads rows, calls these, and stores what they return.
import type { DurableBoxFrame, Outcome, SessionId, Step, TurnId, TurnUsage } from "./wire";

/** One project: one topic in the owner's private chat with the bot, and one Sprite that holds the project's
 * repositories and runs its Claude Code sessions. A schedule is a project too, with its own topic and Sprite, so a
 * scheduled run never competes with interactive work. `sprite` is also the name of the bot token its box connects
 * with. `url` is the Sprite's own HTTP URL, private to the Fly organization: any request to it wakes the Sprite, so it
 * is the doorbell. It is null until the box's first hello reports it. */
export interface Project {
  name: string;
  chat: number;
  topic: number;
  sprite: string;
  url: string | null;
  /** The session the project's next prompt continues; null after `/new`. */
  current: SessionId | null;
  lastActivityAt: number | null;
}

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

export type Command =
  | { kind: "new" }
  | { kind: "stop" }
  | { kind: "status" }
  | { kind: "usage" }
  | { kind: "cron"; command: ScheduleCommand }
  | { kind: "project"; command: ProjectCommand };

/** `/cron add <5-field cron> <prompt>`, `/cron list`, `/cron rm <id>`. A schedule is the owner's standing prompt; what
 * the run does is Claude Code's, as for any message. */
export type ScheduleCommand =
  | { kind: "add"; cron: string; text: string }
  | { kind: "list" }
  | { kind: "remove"; id: string };

/** `/project new <name>` creates the project's topic (createForumTopic takes seconds, so never on a message's path)
 * and its row; services/sprites provisions the Sprite of the same name. `/project list` shows each with its state. */
export type ProjectCommand = { kind: "new"; name: string } | { kind: "list" };

/** What the owner said: a command for the bot, or a prompt for Claude Code. Only the bot's own commands are taken;
 * any other text, including Claude Code's slash commands (`/auto ...`), goes to Claude Code verbatim. */
export type Said = { kind: "prompt"; text: string } | { kind: "command"; command: Command };

/** A Claude Code session. It lives on its project's Sprite for life: its transcript is on that disk, and `--resume`
 * reads it there. Its running state is not stored: it is derived from its turns. */
export interface Session {
  id: SessionId;
  project: string;
  createdAt: number;
  lastTurnAt: number;
  /** True until a box accepted a turn of it: the box starts it with `--session-id`, afterwards always `--resume`. */
  fresh: boolean;
}

/** queued: stored, not sent (Sprite asleep, or the plan's limit). sent: on the wire, not yet accepted. Then the box's
 * own states. Only ever moves right; `finished` is final. */
export type TurnState = "queued" | "sent" | "accepted" | "started" | "finished";

export const RANK: Readonly<Record<TurnState, number>> = { queued: 0, sent: 1, accepted: 2, started: 3, finished: 4 };

export interface Turn {
  id: TurnId;
  session: SessionId;
  project: string;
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

/** Parse the owner's text. `/new`, `/stop`, `/status`, `/usage`, `/cron ...`, `/project ...` (with or without
 * `@<bot>`); everything else is a prompt. */
export function said(text: string): Said {
  throw new Error("not implemented");
}

/** Which session a prompt goes to:
 *  - a reply to a bot message that belongs to a session -> that session (even an older one: the owner picked it)
 *  - else the project's current session -> continue it
 *  - else -> a new session on the project's Sprite, which becomes current.
 * `/new` clears `current` before this runs, so the next prompt starts fresh. */
export type Plan = { kind: "continue"; session: Session } | { kind: "start"; session: Session };

export function plan(project: Project, repliedTo: Session | null, current: Session | null, newId: SessionId, now: number): Plan {
  throw new Error("not implemented");
}

/** How a turn reaches its project's Sprite right now. */
export type Reach =
  | { kind: "send" }
  /** Ring the doorbell, unless it rang less than RING_AGAIN_MS ago; the turn waits as `queued` for the box's hello. */
  | { kind: "ring"; url: string; ringAgain: boolean }
  /** The Sprite was never provisioned (no hello yet, so no URL): the turn waits, and the owner is told once. */
  | { kind: "unprovisioned" }
  /** The subscription's usage limit; retry at `until`. */
  | { kind: "limited"; until: number };

export const RING_AGAIN_MS = 15_000;

export function reach(project: Project, connected: boolean, rangAt: number | null, limitedUntil: number | null, now: number): Reach {
  // if limitedUntil !== null && limitedUntil > now -> limited
  // if connected -> send
  // if project.url -> ring, ringAgain = rangAt === null || now - rangAt >= RING_AGAIN_MS
  // else -> unprovisioned
  throw new Error("not implemented");
}

/** A project's Sprite is kept out of cold for an hour after the project's last activity, by a doorbell request every
 * 4 minutes: a Sprite goes cold after 5-10.5 min idle, and a cold wake can take 11-13 s. */
export const KEEP_WARM_EVERY_MS = 4 * 60_000;
export const KEEP_WARM_FOR_MS = 3600_000;

/** When to ring the project's doorbell next to keep it warm, or null when its window has closed (or it has no URL).
 * The next ring is KEEP_WARM_EVERY_MS after the later of the last activity and the last ring. */
export function keepWarmAt(project: Project, lastRangAt: number | null, now: number): number | null {
  throw new Error("not implemented");
}

/** The turn after a durable frame from its box. Monotonic by RANK: a frame that would move a turn back or sideways (a
 * resend after a reconnect, `accepted` after `started`) returns the turn unchanged, so applying any frame twice is a
 * no-op. `finished` sets outcome, reply, usage, finishedAt. */
export function advance(turn: Turn, frame: DurableBoxFrame): Turn {
  throw new Error("not implemented");
}

/** Turns to send again when a project's box says hello: every turn of the project still `sent` (the box may never have
 * got it; it dedupes by turn id if it did) and every `queued` one, oldest first, at most one in flight per session. */
export function resendOnHello(turns: readonly Turn[]): Turn[] {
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
