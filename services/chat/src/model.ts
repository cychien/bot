// The Desk's domain: projects and their Sprites, the Claude Code sessions in each project's topic, the turns sent to
// boxes, and the rules that move them. Every rule is a pure function here, so routing and delivery are tested without a
// Durable Object; desk.ts only loads rows, calls these, and stores what they return.
import type { Outcome, TurnFrame, SessionId, Step, TurnId, TurnUsage } from "./wire";

/** One project: one topic in the owner's private chat with the bot, and one Sprite that holds the project's
 * repositories and runs its Claude Code sessions. The Desk learns of a project when its Sprite's box first says hello
 * (services/sprites provisions the Sprite; the Desk never creates one), and opens its topic then. `sprite` is also the
 * name of the bot token its box connects with, and names its doorbell (doorbellUrl). `topic` is null until its topic is
 * created. */
export interface Project {
  name: string;
  chat: number;
  topic: number | null;
  sprite: string;
  /** The session the project's next prompt continues; null after `/new`. */
  current: SessionId | null;
  lastActivityAt: number | null;
  /** The name the owner gave a bot made in the client; null for a project a box registered. */
  label: string | null;
  /** What a bot made in the client is for, as its CLAUDE.md says; null for a project a box registered. */
  job: string | null;
  /** A bot made in the client moves from making to ready on its box's first hello; null for any other project. */
  state: BotState | null;
}

export type BotState = "making" | "ready" | "failed" | "deleting";

/** A slug of the name the owner gave a bot, which names its Sprite `bot-<id>`: free in `taken`, at most 24 characters. */
export function botId(name: string, taken: (id: string) => boolean): string | null {
  const stem =
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+/, "")
      .slice(0, 20)
      .replace(/-+$/, "") || "bot";
  for (let n = 1; n < 100; n++) {
    const id = n === 1 ? stem : `${stem}-${n}`;
    if (!taken(id)) return id;
  }
  return null;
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
  | { kind: "project"; command: ProjectCommand }
  /** A bot command used wrongly: the reply says how to use it. */
  | { kind: "help"; text: string };

/** `/cron add <5-field cron> <prompt>` in a project's topic, `/cron list`, `/cron rm <id>`. A schedule is the owner's
 * standing prompt for that project; what the run does is Claude Code's, as for any message. */
export type ScheduleCommand =
  | { kind: "add"; cron: string; text: string }
  | { kind: "list" }
  | { kind: "remove"; id: string };

/** `/project list` shows each project with its Sprite's state. Projects are made by services/sprites, not here. */
export type ProjectCommand = { kind: "list" };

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
  /** The owner's message this turn answers, which carries its reaction; null for a schedule's run or a decision. */
  message: number | null;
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
  /** The last few steps, newest last, for the status message and the draft. */
  steps: readonly Step[];
}

/** One posted message per page, in order: index 0 is the status message, the reply pages follow. `draft` is the text
 * last streamed with sendMessageDraft. */
export interface Shown {
  reaction: string | null;
  pages: readonly { message: number; html: string }[];
  draft: string | null;
}

export const NOTHING_SHOWN: Shown = { reaction: null, pages: [], draft: null };

/** The bot's own commands. Telegram adds `@<bot>` to a command picked from its menu in a group-like chat. */
const COMMAND = /^\/(new|stop|status|usage|cron|project)(?:@\w+)?(?:\s+([\s\S]*))?$/;

export const CRON_USAGE = "Use /cron add <minute> <hour> <day> <month> <weekday> <prompt>, /cron list, or /cron rm <id>.";
export const PROJECT_USAGE =
  "Projects are made by services/sprites (project new <name>); a project's topic appears here when its Sprite first connects. /project list shows them.";

/** Parse the owner's text. `/new`, `/stop`, `/status`, `/usage`, `/cron ...`, `/project ...` (with or without
 * `@<bot>`); everything else is a prompt. */
export function said(text: string): Said {
  const m = COMMAND.exec(text.trim());
  if (!m) return { kind: "prompt", text };
  const name = m[1]!;
  const rest = (m[2] ?? "").trim();
  const command = (c: Command): Said => ({ kind: "command", command: c });
  if (name === "new" || name === "stop" || name === "status" || name === "usage") return command({ kind: name });
  if (name === "project") return command(rest === "" || rest === "list" ? { kind: "project", command: { kind: "list" } } : { kind: "help", text: PROJECT_USAGE });
  const words = rest.split(/\s+/).filter(Boolean);
  if (words[0] === "list" && words.length === 1) return command({ kind: "cron", command: { kind: "list" } });
  if (words[0] === "rm" && words.length === 2) return command({ kind: "cron", command: { kind: "remove", id: words[1]! } });
  if (words[0] === "add" && words.length >= 7) {
    const fields = rest.split(/\s+/);
    const prompt = rest.replace(/^add\s+(?:\S+\s+){5}/, "");
    return command({ kind: "cron", command: { kind: "add", cron: fields.slice(1, 6).join(" "), text: prompt } });
  }
  return command({ kind: "help", text: CRON_USAGE });
}

/** Which session a prompt goes to:
 *  - a reply to a bot message that belongs to a session of this project -> that session (the owner picked it)
 *  - else the project's current session -> continue it
 *  - else -> a new session on the project's Sprite, which becomes current.
 * `/new` clears `current` before this runs, so the next prompt starts fresh. */
export type Plan = { kind: "continue"; session: Session } | { kind: "start"; session: Session };

export function plan(project: Project, repliedTo: Session | null, current: Session | null, newId: SessionId, now: number): Plan {
  if (repliedTo && repliedTo.project === project.name) return { kind: "continue", session: repliedTo };
  if (current && current.project === project.name) return { kind: "continue", session: current };
  return { kind: "start", session: { id: newId, project: project.name, createdAt: now, lastTurnAt: now, fresh: true } };
}

/** The URL of the Sprite's `http` service, `https://http--<sprite>--default--<org>.sprites.app`, as the origin the
 * doorbell is rung at, where `org` is the owner's Sprites organization (SPRITES_ORG); null unless both are hostname
 * labels without `--` (the host's separator) and the host fits one label. The doorbell carries the owner's Sprites
 * token, so it rings only this, never a URL a box names: a Sprite of the same name in another organization is another
 * host. */
export function doorbellUrl(sprite: string, org: string): string | null {
  const label = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
  if (![sprite, org].every((part) => label.test(part) && !part.includes("--"))) return null;
  const host = `http--${sprite}--default--${org}`;
  return host.length <= 63 ? `https://${host}.sprites.app` : null;
}

export function isOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).href === `${origin}/`;
  } catch {
    return false;
  }
}

/** How a turn reaches its project's Sprite right now. */
export type Reach =
  | { kind: "send" }
  /** Ring the doorbell, unless it rang less than RING_AGAIN_MS ago; the turn waits as `queued` for the box's hello. */
  | { kind: "ring"; ringAgain: boolean }
  /** The subscription's usage limit; retry at `until`. */
  | { kind: "limited"; until: number };

export const RING_AGAIN_MS = 15_000;
export const DOORBELL_TRIES = 3;

export function reach(connected: boolean, rangAt: number | null, limitedUntil: number | null, now: number): Reach {
  if (limitedUntil !== null && limitedUntil > now) return { kind: "limited", until: limitedUntil };
  if (connected) return { kind: "send" };
  return { kind: "ring", ringAgain: rangAt === null || now - rangAt >= RING_AGAIN_MS };
}

/** The turn after a durable frame from its box. Monotonic by RANK: a frame that would move a turn back or sideways (a
 * resend after a reconnect, `accepted` after `started`) returns the turn unchanged, so applying any frame twice is a
 * no-op. `finished` sets outcome, reply, usage, finishedAt. */
export function advance(turn: Turn, frame: TurnFrame): Turn {
  const to: TurnState = frame.t;
  if (RANK[to] <= RANK[turn.state]) return turn;
  if (frame.t === "started") return { ...turn, state: "started", startedAt: frame.at };
  if (frame.t === "finished") {
    return { ...turn, state: "finished", outcome: frame.outcome, reply: frame.reply, usage: frame.usage, finishedAt: frame.at };
  }
  return { ...turn, state: "accepted" };
}

/** Turns to send again when a project's box says hello: every turn of the project still `sent` (the box may never have
 * got it; it dedupes by turn id if it did) and, for a session with nothing on the wire, its oldest `queued` one. At
 * most one per session, oldest first. */
export function resendOnHello(turns: readonly Turn[]): Turn[] {
  const bySession = new Map<SessionId, Turn[]>();
  for (const t of [...turns].sort((a, b) => a.queuedAt - b.queuedAt)) bySession.set(t.session, [...(bySession.get(t.session) ?? []), t]);
  const out: Turn[] = [];
  for (const list of bySession.values()) {
    const sent = list.find((t) => t.state === "sent");
    if (sent) out.push(sent);
    else if (!busy(list)) {
      const queued = list.find((t) => t.state === "queued");
      if (queued) out.push(queued);
    }
  }
  return out.sort((a, b) => a.queuedAt - b.queuedAt);
}

/** Whether a session has a turn the box has and has not finished. A session is busy iff this holds; nothing stores it. */
export function busy(turns: readonly Turn[]): boolean {
  return turns.some((t) => t.state !== "queued" && t.state !== "finished");
}

export const LIMIT_FALLBACK_MS = 3600_000;

/** The usage-limit instant in a `limited` outcome, or a fallback an hour out when Claude Code gave none (or gave one
 * already past); null for any other outcome. */
export function limitedUntil(outcome: Outcome, now: number): number | null {
  if (outcome.kind !== "limited") return null;
  return outcome.until !== null && outcome.until > now ? outcome.until : now + LIMIT_FALLBACK_MS;
}

/** The steps kept for a running turn: the newest STEPS_KEPT of what it had and what arrived. */
export const STEPS_KEPT = 5;

export function keepSteps(had: readonly Step[], arrived: readonly Step[]): Step[] {
  return [...had, ...arrived].slice(-STEPS_KEPT);
}
