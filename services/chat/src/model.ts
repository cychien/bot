// The Desk's domain: bots (projects) and their Sprites, the Claude Code sessions in each bot's chat, the turns sent to
// boxes, and the rules that move them. Every rule is a pure function here, so routing and delivery are tested without a
// Durable Object; desk.ts only loads rows, calls these, and stores what they return.
import type { DispatchTiming } from "./latency";
import { PROCESS_SHOWN, type Process, type ProcessStep, type TurnStep, addWords, fold, isMark } from "./clientwire";
import { type HarnessId, type Outcome, type Stall, type TurnFrame, type SessionId, type TurnId, type TurnUsage, passageIn } from "./wire";

/** One bot: one chat in the client, and one Sprite that holds its repositories and runs its Claude Code sessions. A
 * bot made in the client is a row from the start; a Sprite services/sprites provisioned becomes one on its box's first
 * hello. `sprite` is also the name of the bot token its box connects with, and names its doorbell (doorbellUrl). */
export interface Project {
  name: string;
  sprite: string;
  createdAt: number;
  lastActivityAt: number | null;
  /** The name the owner gave a bot made in the client; null for a project a box registered. */
  label: string | null;
  /** What a bot made in the client is for, as its CLAUDE.md says; null for a project a box registered. */
  job: string | null;
  specialty?: string;
  /** A bot made in the client moves from making to ready on its box's first hello; null for any other project. */
  state: BotState | null;
  /** The model a new tab starts on, as the owner last picked it; null for the harness's default. */
  model: string | null;
  /** The harness a new conversation starts on. */
  harness: HarnessId;
  /** The harnesses its box runs, as its last hello said; Claude Code alone for a box from before Codex. */
  harnesses: HarnessId[];
  /** The effort the owner last picked for each model, by model value. */
  efforts: Record<string, string>;
  /** Its work waits: its account has no compute time left, or it is `alone`. */
  paused: boolean;
  /** Paused as it used all it may in one go with nobody there, until its owner has it go on. */
  alone: boolean;
  /** The most compute hours that is: 0 for any number, null for the pool's default. */
  aloneHours: number | null;
  /** Work waits for it, and its box said nothing to the rings so far. */
  unreachable: boolean;
  /** The machine provider it lives on, chosen when it was made. */
  provider: string;
  cell?: string | null;
  /** The pool holds its wake, or its first start, in line. */
  queued: boolean;
  /** How many of the account's own bots run at once, while it waits behind them; null while it does not, or waits for a
   * free machine. */
  waitingShare: number | null;
  /** The hash of its picture, which names the picture's URL; null without one. */
  avatar: string | null;
  avatarSeed: string;
  look: string | null;
}

export type BotState = "making" | "ready" | "failed" | "deleting";

/** A slug of the name the owner gave a bot, which names its Sprite `bot-<id>`: free in `taken`, at most 24 characters. */
export function botId(name: string, taken: ReadonlySet<string>): string {
  const stem =
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+/, "")
      .slice(0, 20)
      .replace(/-+$/, "") || "bot";
  if (!taken.has(stem)) return stem;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const id = stem.slice(0, 24 - suffix.length).replace(/-+$/, "") + suffix;
    if (!taken.has(id)) return id;
  }
}

/** A Claude Code session. It lives on its project's Sprite for life: its transcript is on that disk, and `--resume`
 * reads it there. Its running state is not stored: it is derived from its turns. */
export interface Session {
  id: SessionId;
  project: string;
  /** The tab whose conversation it is. */
  tab: TabId;
  createdAt: number;
  lastTurnAt: number;
  /** True until a box accepted a turn of it: the box starts it with `--session-id`, afterwards always `--resume`. */
  fresh: boolean;
  /** Who may write its native session now; turns wait while the owner's terminal holds it. */
  writer: Writer;
  /** Rises each time the writer changes, so a frame about an earlier holder is dropped. */
  writerEpoch: number;
}

export type Writer = "chat" | "terminal";

/** queued: stored, not sent (Sprite asleep, or the plan's limit). sent: on the wire, not yet accepted. Then the box's
 * own states. Only ever moves right; `finished` is final. */
export type TurnState = "queued" | "sent" | "accepted" | "started" | "finished";

export const RANK: Readonly<Record<TurnState, number>> = { queued: 0, sent: 1, accepted: 2, started: 3, finished: 4 };

export interface Waited {
  automation: string;
  /** As the run saw it: what the bot changed since then waits on its own. */
  version: number | null;
  /** The line in the chat that says what the run began for. */
  note: number;
  /** The run said that this was what it waited for. */
  over?: true;
}

export interface Turn {
  timing?: DispatchTiming;
  harness?: HarnessId;
  silentCompletion?: boolean;
  team?: "waiting" | "ready";
  /** `finished`: the owner hears of its end as of work they asked for in a chat. `always`: they asked to be told, so
   * however short it was and wherever they are. */
  tell?: "finished" | "always";
  inbox?: boolean;
  /** The chat its routine belongs to, which is told this turn's reply too. */
  reportTo?: TabId;
  /** The one-time trigger that started it. */
  wait?: Waited;
  /** The owner's message that asked for this work to be finished without them. */
  unattended?: TurnId;
  /** Others set it to work, and the owner has not agreed that it sends or changes anything without them. */
  asksFirst?: true;
  id: TurnId;
  /** The turn whose work this one does: itself, or the one that asked for the connection it carries on after. */
  origin: TurnId;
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
  /** The last few steps, newest last, shown while the turn runs. */
  steps: readonly TurnStep[];
  stalled?: Stall;
  stopping?: true;
  retryAt?: number;
  /** The running turn it was last offered to. */
  steerTarget?: TurnId;
  /** The owner does not want it to wait for the running turn's next step. */
  sendNow?: true;
}

export type TabId = string;

/** One conversation of a bot's chat, which the owner knows as a session: `current` is the harness session behind it. */
export interface Tab {
  id: TabId;
  bot: string;
  title: string;
  main: boolean;
  /** The session the tab's next message continues; null before its first message. */
  current: SessionId | null;
  createdAt: number;
  lastActivityAt: number;
  closedAt: number | null;
  /** The routine whose run opened it; null for a person's. */
  automation: string | null;
  /** History shows it: the owner spoke in it, or the bot wrote in it outside an automation's run. */
  listed: boolean;
  /** The last message the owner saw in it, on any device. */
  seen: number | null;
}

/** Turns of this many of a bot's sessions run at once; another session's turn waits queued until one finishes. Each is a
 * Claude Code process on the bot's Sprite. */
export const RUNNING_TABS = 4;

/** The id of a bot's main tab, which every bot has from its first row. */
export function mainTab(bot: string): TabId {
  return `main:${bot}`;
}

/** Which session a message goes to: the tab's current session, continued; else a new session on its Sprite, which
 * becomes the tab's current. */
export type Plan = { kind: "continue"; session: Session } | { kind: "start"; session: Session };

export function plan(tab: Tab, current: Session | null, newId: () => SessionId, now: number): Plan {
  if (current && current.tab === tab.id) return { kind: "continue", session: current };
  return { kind: "start", session: { id: newId(), project: tab.bot, tab: tab.id, createdAt: now, lastTurnAt: now, fresh: true, writer: "chat", writerEpoch: 0 } };
}

/** Whether a turn of another session may start now: fewer than RUNNING_TABS of the bot's other sessions have one on its
 * way or running. */
export function hasSlot(runningSessions: readonly SessionId[], session: SessionId): boolean {
  return runningSessions.filter((s) => s !== session).length < RUNNING_TABS;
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
/** A box that has not said `rested` by now is put to sleep as it is. */
export const REST_MS = 15_000;
/** Opening a conversation wakes its bot once in this long, unless the person interacted since the last time: its account
 * pays for a machine that is awake for nothing too. */
export const OPEN_AGAIN_MS = 10 * 60_000;
export const DOORBELL_TRIES = 3;
/** How often a bot is rung once its first tries went by, or while the pool holds it in line: the pool says `admitted`
 * when its turn comes, so there this only covers a lost word. */
export const SLOW_RING_MS = 60_000;
const HOUR_MS = 3_600_000;

export function reach(connected: boolean, rangAt: number | null, limitedUntil: number | null, now: number, againMs = RING_AGAIN_MS): Reach {
  if (limitedUntil !== null && limitedUntil > now) return { kind: "limited", until: limitedUntil };
  if (connected) return { kind: "send" };
  return { kind: "ring", ringAgain: rangAt === null || now - rangAt >= againMs };
}

/** A bot that something waits for while its box has no link, as the Desk rings for it. */
export interface Ringing {
  /** When it was last rung or, if not since its last hello, when its link went: a box that still runs dials again by
   * itself. Null for neither. */
  rangAt: number | null;
  /** Rings since that hello, or since its owner last wanted it tried again, and how many of them its machine answered. */
  rings: number;
  answered: number;
  /** The pool holds its last wake in line. */
  inLine: boolean;
  /** Work waits for it, and not only a person who looks at its machine. */
  work: boolean;
  /** What its owner knows already: that it cannot be reached, or that its work waits for compute time or for them. */
  told: "unreachable" | "paused" | null;
}

/** How long a bot that was rung is let be. A ring that its machine answers holds that awake at its host's cost, so once
 * its owner knows that the box says nothing, it is tried after an hour, then two, and in the end once a day. */
export function ringEvery({ answered, told }: Pick<Ringing, "answered" | "told">): number {
  if (told !== "unreachable" || answered < DOORBELL_TRIES) return RING_AGAIN_MS;
  return Math.min(24, 2 ** (answered - DOORBELL_TRIES)) * HOUR_MS;
}

/** What comes next for it, `at` null for a first ring: another ring, word to its owner, or both. Null once only its
 * owner can start it again. A ring that nobody answers costs nothing, so those go on for as long as the work waits. */
export function nextRing(bot: Ringing): { at: number | null; ring: boolean; tell: boolean } | null {
  if (bot.told === "paused") return null;
  const silent = !bot.inLine && bot.answered >= DOORBELL_TRIES;
  if (silent && !bot.work) return null;
  const tell = bot.work && bot.told === null && !bot.inLine && (silent || bot.rings >= DOORBELL_TRIES);
  const slow = bot.inLine || (!silent && !tell && bot.rings > DOORBELL_TRIES);
  return { at: bot.rangAt === null ? null : bot.rangAt + (slow ? SLOW_RING_MS : ringEvery(bot)), ring: !(silent && tell), tell };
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
      if (queued && queued.team !== "waiting") out.push(queued);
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

// Leave room for the process and JSON escaping in a Desk storage row.
export const MESSAGE_PART = 256 * 1024;

export function* messageParts(text: string) {
  let start = 0;
  while (text.length - start > MESSAGE_PART) {
    let end = start + MESSAGE_PART;
    const newline = text.lastIndexOf("\n", end - 1);
    if (newline >= start + MESSAGE_PART / 2) end = newline + 1;
    else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    yield text.slice(start, end);
    start = end;
  }
  yield text.slice(start);
}

/** The steps a turn's transcript keeps: the newest STEPS_KEPT of what it had and what arrived. */
export const STEPS_KEPT = 300;

export function keepSteps(had: readonly TurnStep[], arrived: readonly TurnStep[]): TurnStep[] {
  const all = [...had];
  for (const step of arrived) {
    if (step.kind === "text") addWords(all, step);
    else all.push(step);
  }
  return all.slice(-STEPS_KEPT);
}

/** How a finished turn got to `reply`: its last PROCESS_SHOWN steps, with the words the reply already holds only pointed
 * at; null when the turn took no step but the reply. `omitted` counts the transcript's steps before those. */
export function processOf(steps: readonly TurnStep[], reply: string): Process | null {
  const all = inReply(fold([], steps), reply);
  if (all.every((step) => step.kind === "said") && all.length < 2) return null;
  const last = all.slice(-PROCESS_SHOWN);
  const before = all.slice(0, -PROCESS_SHOWN).filter((step) => !isMark(step));
  const omittedFailures = before.filter((s) => s.kind === "tool" && s.failed).length;
  return { steps: last, omitted: before.length, ...(omittedFailures && { omittedFailures }) };
}

/** `steps` with each text that `reply` holds turned into where it holds it. From the end, since the last words are the
 * reply's own and may repeat an earlier step's. */
function inReply(steps: readonly ProcessStep[], reply: string): ProcessStep[] {
  let rest = reply;
  return steps.toReversed().map((step) => {
    const passage = step.kind === "text" ? passageIn(rest, step.text) : null;
    if (!passage) return step;
    rest = reply.slice(0, passage.from);
    return { kind: "said" as const, ...passage };
  }).reverse();
}
