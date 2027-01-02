// The client's WebSocket protocol, JSON both ways. The PWA (web/) imports these types, so a frame changed here fails
// the other side's typecheck.
import { parsePosition, POSITION_LABEL, type PositionShare } from "./position";
import type { ComputerView } from "./computerwire";
import type { BotState, TurnState } from "./model";
import { ATTACHMENTS_PER_MESSAGE, SMALL_FILE_MAX_BYTES, FILE_MAX_BYTES, UPLOAD_PART_BYTES, BOT_NAME_LIMIT, BOT_ROLE_LIMIT, SPECIALTY_LIMIT, type AttachmentRef, type Command, type ModelOption, type Outcome, type Stall, type Step, type HarnessId, TERMINAL_SIZE_LIMIT, attachmentRefs, effortValue, harnessId, type Locale, locale, modelValue } from "./wire";

export type { AttachmentRef, BotState, Command, ModelOption, Outcome, Step, TurnState };
export type { LibraryChange, LibraryEntry, LibraryFile, LibraryTree } from "../../gateway/src/contract";
export { ATTACHMENTS_PER_MESSAGE, SMALL_FILE_MAX_BYTES, FILE_MAX_BYTES, UPLOAD_PART_BYTES, BOT_NAME_LIMIT, BOT_ROLE_LIMIT, SPECIALTY_LIMIT };

export const LARGE_UPLOADS = { allowanceGB: 10, retainedGB: 2, days: 7, draftHours: 24 } as const;

/** Why these files cannot go with one message, said before any is uploaded, or null when they can. */
export function attachmentProblem(files: { name: string; size: number }[]): string | null {
  if (files.length > ATTACHMENTS_PER_MESSAGE) return `A message holds at most ${ATTACHMENTS_PER_MESSAGE} files.`;
  const big = files.find((f) => f.size > FILE_MAX_BYTES);
  if (big) return `${big.name} is over 1 GB.`;
  return files.reduce((total, f) => total + f.size, 0) > FILE_MAX_BYTES ? "A message holds up to 1 GB of files." : null;
}

export const RETRY_COOLDOWN_MS = 3_000;
export const MENTION_LIMIT = 5;

export interface BotMention {
  bot: string;
  seed: string;
  name: string;
  start: number;
}

export interface BotTask {
  bot: string;
  name: string;
  tab: string;
  specialty?: string;
}

function parseMentions(value: unknown, body: string): BotMention[] | null {
  if (!Array.isArray(value) || value.length > MENTION_LIMIT) return null;
  const mentions: BotMention[] = [];
  let end = 0;
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return null;
    const { bot, seed, name, start } = entry;
    if (!text(bot, 64) || !text(seed, 64) || !text(name, 64) || !Number.isSafeInteger(start) || start < end ||
        !body.startsWith("@" + name, start) || mentions.some(m => m.bot === bot)) return null;
    mentions.push({ bot, seed, name, start });
    end = start + name.length + 1;
  }
  return mentions;
}

export interface BotView {
  id: string;
  name: string;
  /** Its box holds a link to the Desk now; otherwise a message rings its doorbell first. */
  online: boolean;
  state: BotState;
  /** Its work waits until its account has compute time again or, with `alone`, until its owner has it go on, as it used
   * all it may in one go with nobody there. */
  paused: boolean;
  alone?: true;
  /** The most compute hours that is: 0 for any number, absent for the default. */
  aloneHours?: number;
  /** Set while it waits to run because this many of the account's bots run already, as many as its plan runs at once. */
  waiting?: number;
  /** Set while it waits to run because no machine is free. */
  queued?: true;
  /** Set while work waits for it and nobody there says anything. */
  unreachable?: true;
  /** What the owner made it for; null for a project registered outside the client. */
  job: string | null;
  specialty?: string;
  /** The model a new tab starts on, as the owner last picked it: null for Claude Code's default. */
  model: string | null;
  /** The effort the owner last picked for each model, by model value ("default" for Claude Code's default model). */
  efforts: Record<string, string>;
  /** The harness its new conversations start on, and the ones its machine runs. */
  harness: HarnessId;
  harnesses: HarnessId[];
  /** The machine provider its computer runs on, such as `sprites`. */
  provider: string;
  /** Where its picture loads from, or null for the generated avatar. */
  avatar: string | null;
  /** Draws its generated avatar until it has a `look`. It never changes, so it also tells this bot from a later one under its id. */
  avatarSeed: string;
  /** The seed of the look the owner drew for it since it was made. */
  look?: string;
  /** The worktrees on its machine, the last used first; absent while it has none. */
  worktrees?: WorktreeView[];
}

/** A folder with one change to a repository, made for one session at a time. */
export interface WorktreeView {
  id: string;
  /** The repository's folder on the bot's machine. */
  repo: string;
  /** Its branch, or its folder's name while it is on none. */
  name: string;
  /** The session that has it, or null once that was deleted. */
  tab: string | null;
  usedAt: number;
  /** The files that are only in it. */
  changes: number;
  /** A copy of it anyone with the link can open, and until when. */
  preview: { url: string; until: number } | null;
}

const BOTS_ORDERED = 1_000;
const ALONE_HOURS_LIMIT = 1_000;

/** `items` in the order `ids` gives, then those it does not name, in the order they had. */
export function arranged<T>(items: T[], ids: string[], idOf: (item: T) => string): T[] {
  const at = new Map(ids.map((id, i) => [id, i]));
  const place = (item: T) => at.get(idOf(item)) ?? ids.length;
  return items.toSorted((a, b) => place(a) - place(b));
}

/** The models each of a bot's agents offers. */
export type Catalogs = Partial<Record<HarnessId, ModelOption[]>>;

export interface TabView {
  id: string;
  bot: string;
  /** Empty until the tab's first message names it. */
  title: string;
  main: boolean;
  /** Archived runs and sessions closed by older clients. Manual tab visibility stays on the device. */
  closedAt: number | null;
  /** A turn of it is on its way to the bot or running. */
  running: boolean;
  /** A turn of it waits: for one of the bot's RUNNING_TABS slots, or for its Sprite. */
  queued: boolean;
  lastActivityAt: number;
  /** The model and effort its conversation runs with; null for the harness's default. */
  model: string | null;
  effort: string | null;
  /** The agent its conversation runs on. */
  harness: HarnessId;
  /** Where its conversation is held: the chat, the owner's terminal, or on its way back from one (what was said there is
   * being written into the chat). Absent: the chat. */
  view?: TabMode;
  /** The terminal's ticket while it is open, for every device of the owner to join. */
  ticket?: string;
  standalone?: true;
  /** The routine or rule whose run opened it. Absent: a person's. */
  automation?: string;
  /** Set once the owner spoke in an automation's run: it is listed among their sessions from then on. */
  joined?: true;
  /** Whether that automation runs on a schedule or on events; absent once it was removed. */
  openedBy?: "routine" | "rule";
  /** The last message the owner saw in it, on any device; absent before the first. */
  seen?: number;
  /** What its chat goes on for by itself, the next to end first. */
  waits?: TabWait[];
}

/** A one-time automation: it runs at `until`, or once what it waits for comes. */
export interface TabWait {
  id: string;
  title: string;
  on: "event" | "schedule" | "once";
  until: number;
}

export type TabMode = "chat" | "terminal" | "returning";

export { DEFAULT_MODEL } from "./wire";

export const TAB_TITLE_LIMIT = 60;
/** The characters of a tab's first message that name it. */
export const TAB_TITLE_FROM_MESSAGE = 40;
const TAB_ID = /^[A-Za-z0-9:_-]{1,80}$/;

/** A tab's name from its first message: the start of its first line. */
export function tabTitle(text: string): string {
  const line = text.trim().split("\n")[0]!.replace(/\s+/g, " ");
  return line.length <= TAB_TITLE_FROM_MESSAGE ? line : `${line.slice(0, TAB_TITLE_FROM_MESSAGE - 1).trimEnd()}…`;
}

export type Role = "owner" | "bot" | "note" | "card";

/** One row of History or of Run history. `line` is what was said last in it, or where a search found its words, which
 * `message` then points at. */
export interface SessionItem {
  tab: TabView;
  line: string;
  message: number | null;
}

export interface SessionPage {
  items: SessionItem[];
  /** Where the next page starts; null at the end. */
  next: string | null;
}

export interface InboxItem {
  id: number;
  bot: string;
  tab: string;
  title: string;
  kind: "finished" | "routine" | "trigger" | "alert" | "question" | "review" | "pull" | "approval" | "connection" | "blocked" | "native" | "notice" | "error";
  summary: string;
  at: number;
  read: boolean;
}

const REQUESTS = ["question", "approval", "review", "connection"] as const;
const BLOCKERS = [...REQUESTS, "blocked", "native"] as const;

const quoted = (kinds: readonly string[]) => kinds.map((kind) => `'${kind}'`).join(", ");
export const REQUEST_KINDS = quoted(REQUESTS);
/** The messages that say what a bot cannot go on without the owner for, each until it is resolved. */
export const NEEDS_OWNER = `inbox IN (${quoted(BLOCKERS)})`;

/** One thing that needs the owner, as `NEEDS_OWNER` finds it. */
export interface Need {
  id: number;
  bot: string;
  tab: string;
  kind: (typeof BLOCKERS)[number];
}

export function needsOwner(kind: InboxItem["kind"]): kind is Need["kind"] {
  return (BLOCKERS as readonly string[]).includes(kind);
}

/** Whether no card in the chat closes it, so the Inbox lets the owner dismiss it. */
export function dismissible(kind: InboxItem["kind"]): boolean {
  return needsOwner(kind) && !(REQUESTS as readonly string[]).includes(kind);
}

/** Whether its devices hear of it at once, under the owner's Needs you setting. */
export function isUrgent(kind: InboxItem["kind"]): boolean {
  return needsOwner(kind) || kind === "notice" || kind === "error";
}

/** What the owner's devices are notified of, and the devices: those that allowed it, and Macs with the app running. */
export interface NotificationSettings {
  needs: boolean;
  finished: boolean;
  devices: { name: string; current: boolean }[];
}

export const NOTIFICATIONS = ["needs", "finished"] as const;
export type NotificationKind = (typeof NOTIFICATIONS)[number];

export interface InboxPage {
  items: InboxItem[];
  more: boolean;
}

/** A value in a card's data, as an ability's card fields hold it. */
export type CardValue = string | number | boolean | null | (string | number | boolean)[];

/** Something an ability shows in a bot's chat (spec/ability.md, Cards): which of its cards, the data it was shown with,
 * and, once closed, how it ended in words. Bucky's own cards (the bot's question, a change to its settings) are the
 * built-in `bucky` ability's. A device draws it from the card's view in the catalog. */
export interface CardView {
  id: string;
  ability: string;
  card: string;
  data: Record<string, CardValue>;
  autoMerge?: boolean;
  state: "open" | "closed";
  outcome: string | null;
}

const BUILT_IN_INBOX: Record<string, "question" | "connection" | "approval"> = { question: "question", connect: "connection", approval: "approval" };

export function cardInbox(card: CardView): "question" | "connection" | "approval" | "review" | "pull" | null {
  if (card.state !== "open") return null;
  if (card.ability === "bucky") return BUILT_IN_INBOX[card.card] ?? null;
  return card.autoMerge ? "pull" : "review";
}

function changeTitle(title: string) {
  return title.replace(/^(Changed|Removed|Undid a change to) (soul|instructions)$/, "$1 role");
}

/** A card as a Desk stored it before abilities drew cards, read into today's shape; a paid call's or a run budget's,
 * which no longer has a card, as the line of text it said. */
export function storedCard(value: unknown): CardView | { note: string } | null {
  if (!value || typeof value !== "object") return null;
  const c = value as Record<string, unknown>;
  if (typeof c.ability === "string") {
    const card = c as unknown as CardView;
    if (card.ability === "bucky" && card.card === "change" && typeof card.data.title === "string") {
      return { ...card, data: { ...card.data, title: changeTitle(card.data.title) } };
    }
    return card;
  }
  const state: CardView["state"] = c.state === "open" ? "open" : "closed";
  const outcome = typeof c.outcome === "string" ? c.outcome : null;
  const detail = typeof c.detail === "string" ? c.detail : "";
  const title = typeof c.title === "string" ? c.title : "";
  const links = Array.isArray(c.links) ? (c.links as { label: string; url: string }[]) : [];
  const id = String(c.id);
  if (c.kind === "question") return { id, ability: "bucky", card: "question", data: { question: detail, options: (c.options as string[]) ?? [], multi: c.multi === true }, state, outcome };
  if (c.kind === "change") {
    const change = (c.change ?? {}) as { id?: number; pending?: boolean };
    return { id, ability: "bucky", card: "change", data: { title: changeTitle(title), detail, version: change.id ?? 0, pending: change.pending === true }, state, outcome };
  }
  if (c.kind === "review") {
    const [, repo = "", number = "0"] = /^Review (.+)#(\d+)$/.exec(title) ?? [];
    const url = links.find((l) => l.label === "Pull request")?.url ?? "";
    const preview = links.find((l) => l.label === "Preview")?.url ?? null;
    return { id, ability: "coding", card: "change-ready", data: { repo, number: Number(number), title: detail, summary: detail, url, preview }, state, outcome };
  }
  return { note: [title, detail].filter(Boolean).join(": ") + (outcome ? ` (${outcome})` : "") };
}

/** Where in a turn something else came into the chat: a file the bot handed over, or another message. `during` words the
 * bot was still writing, which go before it once they are whole. */
export type Mark = ({ kind: "file"; file: AttachmentRef } | { kind: "message"; id: number }) & { during?: true };

/** What the Desk keeps of a turn as it goes: the box's steps, and its own marks between them. */
export type TurnStep = Step | Mark;

/** A turn's process as a device draws it: the bot's words between tool calls, and each tool call with whether it
 * failed (null while it runs). Inputs and outputs load on demand, from the turn's transcript. `said` stands for words
 * the reply holds, from one of its characters to another. */
export type ProcessStep =
  | Extract<Step, { kind: "text" }>
  | { kind: "tool"; id: string | null; name: string; summary: string; failed: boolean | null }
  | { kind: "said"; from: number; to: number }
  | Mark;

export function isMark(step: { kind: string }): step is Mark {
  return step.kind === "file" || step.kind === "message";
}

/** Adds words to a turn's steps, before what came into the chat while they were written. */
export function addWords<T extends { kind: string }>(steps: T[], words: T): void {
  let at = steps.length;
  for (let last = steps[at - 1]; last && isMark(last) && last.during; last = steps[at - 1]) {
    const { during: _, ...mark } = last;
    steps[--at] = mark as unknown as T;
  }
  steps.splice(at, 0, words);
}

/** A finished turn's process: its last PROCESS_SHOWN steps, and how many came before them. */
export interface Process {
  steps: ProcessStep[];
  omitted: number;
  omittedFailures?: number;
  durationMs?: number;
}

export const PROCESS_SHOWN = 100;

/** A step of a turn's transcript: a process step with the tool call's input and output. */
export type TranscriptStep =
  | { kind: "text"; text: string }
  | { kind: "tool"; id: string | null; name: string; summary: string; failed: boolean | null; detail: string | null; output: string | null };

/** `steps` as the box sent them, folded into a transcript: each result joins its tool call. */
export function transcript(steps: readonly TurnStep[]): TranscriptStep[] {
  const out: TranscriptStep[] = [];
  const tools = new Map<string, Extract<TranscriptStep, { kind: "tool" }>>();
  for (const s of steps) {
    if (isMark(s)) continue;
    if (s.kind === "text") out.push({ kind: "text", text: s.text });
    else if (s.kind === "tool") {
      const tool = { kind: "tool" as const, id: s.id ?? null, name: s.name, summary: s.summary, failed: null, detail: s.detail ?? null, output: null };
      if (s.id) tools.set(s.id, tool);
      out.push(tool);
    } else {
      const tool = tools.get(s.id);
      if (tool) Object.assign(tool, { failed: s.failed, output: s.text });
    }
  }
  return out;
}

/** `process` with `arrived` folded in, inputs and outputs left out. */
export function fold(process: readonly ProcessStep[], arrived: readonly TurnStep[]): ProcessStep[] {
  const out = [...process];
  for (const s of arrived) {
    if (isMark(s)) out.push(s);
    else if (s.kind === "text") addWords(out, s);
    else if (s.kind === "tool") out.push({ kind: "tool", id: s.id ?? null, name: s.name, summary: s.summary, failed: null });
    else {
      const at = out.findLastIndex((p) => p.kind === "tool" && p.id === s.id);
      if (at >= 0) out[at] = { ...(out[at] as Extract<ProcessStep, { kind: "tool" }>), failed: s.failed };
    }
  }
  return out;
}

/** A step as a device is sent it live: no tool input, no output text. */
export function light(step: Step): Step {
  if (step.kind === "tool") return { kind: "tool", name: step.name, summary: step.summary, ...(step.id === undefined ? {} : { id: step.id }) };
  if (step.kind === "result") return { ...step, text: "" };
  return step;
}

/** The run of a routine whose result a message tells in the chat the routine belongs to. */
export interface MessageRun {
  kind: "routine" | "trigger" | "repair";
  automation: string;
  title: string;
  tab: string;
}

export type MessageAttachment = AttachmentRef & { expired?: true };

/** One line of a bot's chat. `turn` ties an owner message to the turn it started and a bot message to the turn it ends. */
export interface MessageView {
  id: number;
  bot: string;
  tab: string;
  role: Role;
  text: string;
  turn: string | null;
  /** A bot message's outcome; null for every other role. */
  outcome: (Outcome & { recovery?: "available" | "resumed" }) | null;
  /** The owner's own id for a message they sent, so the sending device matches it to its pending copy. */
  clientId: string | null;
  attachments: MessageAttachment[];
  card: CardView | null;
  /** How a bot message's turn got to its reply; null for every other role, and for turns from before transcripts. */
  process: Process | null;
  run?: MessageRun;
  /** A note in the bot's own words, which reads as a message of its own. */
  spoken?: true;
  connectionNotice?: true;
  task?: BotTask;
  mentions?: BotMention[];
  at: number;
}

export function expireAttachments(messages: MessageView[], keys: ReadonlySet<string>): MessageView[] {
  const expired = (file: MessageAttachment) => !file.expired && keys.has(file.key);
  if (!messages.some(m => m.attachments.some(expired))) return messages;
  return messages.map(m => m.attachments.some(expired)
    ? { ...m, attachments: m.attachments.map(file => expired(file) ? { ...file, expired: true as const } : file) }
    : m);
}

/** A turn that has not finished, as a device joining mid-turn needs it. */
export interface TurnView {
  team?: "waiting" | "ready";
  id: string;
  bot: string;
  tab: string;
  state: TurnState;
  startedAt?: number;
  steps: ProcessStep[];
  stalled?: Stall;
  stopping?: true;
  retrying?: true;
  /** It reads nothing while it runs: its reply goes to others, or its conversation moves to another agent after it. */
  readsNothing?: true;
  /** Its message is on its way into the running turn, or that one is ending for it. */
  sendNow?: true;
}

export type EventBody =
  | { kind: "info"; bot: string; rev: number }
  /** `unread`, and `inboxUnread` below: how many the Inbox lists, so also what was read and still needs the owner. */
  | { kind: "inbox"; unread: number; needs?: Need[] }
  | { kind: "message"; message: MessageView }
  | { kind: "files-expired"; keys: string[] }
  /** A message leaves the chat. When a Stop took it back before the bot read it, the page whose Stop it was (`by`) puts
   * it in front of what is typed there. The newest comes first. */
  | { kind: "unsent"; message: MessageView; by?: string }
  | { kind: "turn"; turn: TurnView }
  | { kind: "bot"; bot: BotView }
  /** A tab opened, was renamed, closed, reopened, or started or stopped running. */
  | { kind: "tab"; tab: TabView }
  | { kind: "tab-gone"; bot: string; id: string }
  /** The slash commands the owner can type to a bot. */
  | { kind: "commands"; bot: string; commands: Command[] }
  /** The models the owner can pick for a bot, as Claude Code's `/model` lists them on its Sprite. */
  | { kind: "models"; bot: string; models: ModelOption[] }
  /** The models one of the bot's agents offers, so a conversation can move to it. */
  | { kind: "catalog"; bot: string; harness: HarnessId; models: ModelOption[] }
  | { kind: "order"; bots: string[] }
  | { kind: "gone"; id: string };

export interface BrowserTiming {
  ack: number;
  accepted: number;
  started: number;
  first_text: number | null;
  first_tool: number | null;
  complete: number;
}

function browserTiming(value: unknown): BrowserTiming | null {
  if (!value || typeof value !== "object") return null;
  const { ack, accepted, started, first_text, first_tool, complete } = value as Record<string, unknown>;
  const valid = (ms: unknown): ms is number => typeof ms === "number" && Number.isInteger(ms) && ms >= 0 && ms <= 86_400_000;
  if (!valid(ack) || !valid(accepted) || !valid(started) || !valid(complete) || ack > accepted || accepted > started || started > complete) return null;
  const phase = (ms: unknown): ms is number | null => ms === null || (valid(ms) && ms >= started && ms <= complete);
  if (!phase(first_text) || !phase(first_tool)) return null;
  return { ack, accepted, started, first_text, first_tool, complete };
}

export type ClientFrame =
  | { t: "timing"; clientId: string; timing: BrowserTiming }
  | ({ t: "hello"; since: number | null; caps?: string[] } & Locale)
  /** The tab this device shows while it is in front of the owner, or null when it shows none or is hidden. `tab` null
   * means the bot's main tab, as an older page says it. `here`: whether they use the device now, whatever it shows. It
   * is said again after each reply, which tells the Desk that they saw it. `opened` when the person just brought the tab
   * there, and `composing` while they write: either wakes a sleeping bot. */
  | { t: "focus"; bot: string | null; tab: string | null; here?: boolean; opened?: true; composing?: true }
  /** Interaction reported by older clients. */
  | { t: "active"; bot: string }
  /** The owner's bots use this computer no more. */
  | { t: "forget-computer"; id: string }
  | { t: "inbox-read"; id: number; through: boolean }
  /** The owner marks a chat read without opening it. */
  | { t: "seen"; bot: string; tab: string }
  | { t: "inbox-dismiss"; id: number }
  /** `tab` null means the bot's main tab, as an older page sends it. */
  | { t: "send"; bot: string; tab: string | null; clientId: string; text: string; attachments: AttachmentRef[]; mentions?: BotMention[]; position?: PositionShare }
  /** `clientId` names this Stop, for the messages it takes back. An older page sends none and gets none back. */
  | { t: "stop"; bot: string; tab: string | null; clientId?: string }
  /** The running turn reads what waits behind it now, or ends for it. */
  | { t: "send-now"; bot: string; tab: string | null }
  /** The device names a new tab's id itself, so it can show the tab at once and a resent `open` makes one tab. */
  | { t: "tab"; op: "open"; bot: string; tab: string }
  | { t: "tab"; op: "rename"; bot: string; tab: string; title: string }
  /** `leave`: the owner closed the tab on this device. The session stays, and its process on the bot's machine ends once
   * it has nothing left to do. `close` and `delete` are from older pages. */
  | { t: "tab"; op: "leave" | "close" | "reopen" | "delete"; bot: string; tab: string }
  /** The owner picked a model and effort in a tab, as `/model` does: its conversation runs its next turn with them, and
   * every new tab of the bot starts on them. */
  /** `harness`: the agent the model is one of, which moves the tab's conversation to it; none means the one it is on. */
  | { t: "model"; bot: string; tab: string | null; model: string; effort: string | null; harness?: HarnessId }
  /** The harness the bot's new conversations start on. */
  | { t: "harness"; bot: string; harness: HarnessId }
  /** How many compute hours the bot may use in one go with nobody there: 0 for any number. */
  | { t: "alone"; bot: string; hours: number }
  /** Open the tab's conversation in a terminal of `cols` by `rows`, or bring it back to the chat. */
  | { t: "view"; bot: string; tab: string | null; view: "chat" | "terminal"; cols: number; rows: number }
  /** `provider`: the computer it lives on, one the Create form offered; absent from an app built before the choice.
   * `harness`: the agent its conversations start on; absent means Claude Code. */
  | { t: "make"; clientId: string; name: string; job: string; specialty?: string; provider?: string; harness?: HarnessId; avatar?: string }
  /** Set up again a bot whose setup failed, or ring at once for one that is `unreachable`. */
  | { t: "retry"; bot: string; turn?: string }
  | { t: "rename"; bot: string; name: string }
  /** The owner arranged the bot list: every bot, the first on top. */
  | { t: "order"; bots: string[] }
  /** A bot's picture as an `AVATAR_TYPES` data URL, or null to remove it. */
  | { t: "avatar"; bot: string; image: string | null }
  /** The generated avatar the owner drew for it. */
  | { t: "look"; bot: string; seed: string }
  /** Delete a worktree, with what is only in it. */
  | { t: "worktree-remove"; bot: string; id: string }
  | { t: "delete"; bot: string };

export type ServerFrame =
  /** Everything a device needs to draw: the bots, each bot's latest messages, and turns still running. `account`: whose
   * log `seq` counts in. */
  | { t: "snapshot"; seq: number; account?: string; bots: BotView[]; tabs: TabView[]; messages: MessageView[]; turns: TurnView[]; commands: Record<string, Command[]>; models: Record<string, ModelOption[]>; catalogs?: Record<string, Catalogs>; inboxUnread?: number; needs?: Need[]; computers?: ComputerView[] }
  /** One durable change, in order. A device keeps the last `seq` and says it, and its `account`, when it connects again. */
  | ({ t: "event"; seq: number } & EventBody)
  /** Steps aren't in the event log, so catch-up also refreshes unfinished turns. */
  | { t: "ready"; seq: number; account?: string; turns?: TurnView[]; inboxUnread?: number; needs?: Need[]; computers?: ComputerView[] }
  /** The owner's message is stored; the device swaps its pending copy for `message`. */
  | { t: "sent"; clientId: string; message: MessageView }
  /** The bot a `make` asked for is being set up; the device opens its chat. */
  | { t: "made"; clientId: string; bot: BotView }
  /** The steps a running turn took since the last, `light`, which a device folds into its process. */
  | { t: "step"; turn: string; bot: string; tab: string; steps: TurnStep[] }
  | { t: "delta"; turn: string; bot: string; tab: string; text: string }
  /** Not durable: which bots hold the library at its last saved commit, on every change. */
  | { t: "library"; sync: LibrarySync }
  /** Not durable: the owner's computers that lend their bots something, on every change. */
  | { t: "computers"; computers: ComputerView[] }
  /** Not durable: the answer to the device's `view`. `terminal` holds the ticket to dial when it opened; `reason` says
   * why it did not. */
  | { t: "view"; bot: string; tab: string; view: "chat" | "terminal"; terminal: { ticket: string } | null; reason: string | null }
  /** The Desk could not take this frame (an unknown bot, an empty message). */
  | { t: "refused"; clientId: string | null; reason: string };

/** Whether each bot holds the library the owner saved last: `pending` until its box reports, `failed` with skit's words. */
export interface LibrarySync {
  commit: string | null;
  bots: { bot: string; name: string; state: "synced" | "pending" | "failed"; detail: string | null }[];
}

/** Room for a pasted log or document, inside what one WebSocket message and one Desk row hold. */
export const MESSAGE_LIMIT = 200_000;
/** The longest data URL of a bot's picture. The page keeps its 256px picture within it, as WebP or else as JPEG. */
export const AVATAR_LIMIT = 100 * 1024;

const AVATAR_DATA_URL = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

const AVATAR_SIGNATURES: Record<string, (bytes: Uint8Array) => boolean> = {
  png: (b) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, i) => b[i] === byte),
  jpeg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  webp: (b) => String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WEBP",
};

/** A bot's picture from its data URL, or null unless it is a PNG, JPEG or WebP whose bytes are that image. */
export function avatarImage(value: unknown): { type: string; bytes: Uint8Array } | null {
  if (typeof value !== "string" || value.length > AVATAR_LIMIT) return null;
  const match = AVATAR_DATA_URL.exec(value);
  if (!match) return null;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(match[2]!), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  return bytes.length >= 12 && AVATAR_SIGNATURES[match[1]!]!(bytes) ? { type: `image/${match[1]}`, bytes } : null;
}
/** How many of a bot's messages a snapshot carries; older ones load on scroll. */
export const SNAPSHOT_MESSAGES = 50;

function termSize(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= TERMINAL_SIZE_LIMIT;
}

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length <= max ? value : null;
}

/** What a device hears about a frame it waits on that the Desk cannot read, or null when it waits on nothing. */
export function unreadable(data: string): Extract<ServerFrame, { t: "refused" }> | null {
  let f: { t?: unknown; clientId?: unknown; text?: unknown } | null;
  try {
    f = JSON.parse(data);
  } catch {
    return null;
  }
  const clientId = f?.t === "send" || f?.t === "make" ? text(f.clientId, 64) : null;
  if (!clientId) return null;
  const long = typeof f?.text === "string" && f.text.length > MESSAGE_LIMIT;
  return { t: "refused", clientId, reason: long ? "This message is too long. Send it as a file." : "Bucky could not read this. Reload the page and try again." };
}

export type QuickReply = { bot: string; tab: string; clientId: string; text: string; message: number; choice?: number };

export function quickReply(b: Record<string, unknown>): QuickReply | null {
  const bot = text(b.bot, 64);
  const tab = text(b.tab, 80);
  const clientId = text(b.clientId, 64);
  const words = text(b.text, MESSAGE_LIMIT)?.trim();
  if (!bot || !tab || !TAB_ID.test(tab) || !clientId || !words) return null;
  const { message, choice } = b;
  if (typeof message !== "number" || !Number.isSafeInteger(message) || message < 1) return null;
  if (choice !== undefined && (typeof choice !== "number" || !Number.isSafeInteger(choice) || choice < 0)) return null;
  return { bot, tab, clientId, text: words, message, choice };
}

export function parseClientFrame(data: string): ClientFrame | null {
  let f: unknown;
  try {
    f = JSON.parse(data);
  } catch {
    return null;
  }
  if (!f || typeof f !== "object") return null;
  const frame = f as Record<string, unknown>;
  const bot = text(frame.bot, 64);
  const tab = frame.tab === undefined || frame.tab === null ? null : typeof frame.tab === "string" && TAB_ID.test(frame.tab) ? frame.tab : undefined;
  if (tab === undefined) return null;
  switch (frame.t) {
    case "hello":
      return {
        t: "hello",
        ...(Array.isArray(frame.caps) && frame.caps.includes("info") ? { caps: ["info"] } : {}),
        ...locale(frame),
        since: typeof frame.since === "number" && Number.isSafeInteger(frame.since) ? frame.since : null,
      };
    case "focus": {
      const here = typeof frame.here === "boolean" ? { here: frame.here } : {};
      if (frame.bot === null) return { t: "focus", bot: null, tab: null, ...here };
      if (typeof frame.bot !== "string" || frame.bot.length > 64) return null;
      return { t: "focus", bot: frame.bot, tab, ...here, ...(frame.opened === true ? { opened: true } : {}), ...(frame.composing === true ? { composing: true } : {}) };
    }
    case "forget-computer": {
      const id = text(frame.id, 36);
      return id ? { t: "forget-computer", id } : null;
    }
    case "active":
      return typeof frame.bot === "string" && frame.bot.length <= 64 ? { t: "active", bot: frame.bot } : null;
    case "inbox-read":
      return frame.bot === undefined && typeof frame.id === "number" && Number.isSafeInteger(frame.id) && frame.id > 0 && typeof frame.through === "boolean"
        ? { t: "inbox-read", id: frame.id, through: frame.through } : null;
    case "seen":
      return bot && tab ? { t: "seen", bot, tab } : null;
    case "inbox-dismiss":
      return typeof frame.id === "number" && Number.isSafeInteger(frame.id) && frame.id > 0 ? { t: "inbox-dismiss", id: frame.id } : null;
    case "timing": {
      const clientId = text(frame.clientId, 64);
      const timing = browserTiming(frame.timing);
      return clientId && timing ? { t: "timing", clientId, timing } : null;
    }
    case "send": {
      const clientId = text(frame.clientId, 64);
      const body = text(frame.text, MESSAGE_LIMIT);
      const attachments = frame.attachments === undefined ? [] : attachmentRefs(frame.attachments, FILE_MAX_BYTES);
      if (attachments && attachmentProblem(attachments)) return null;
      const mentions = frame.mentions === undefined ? [] : parseMentions(frame.mentions, body ?? "");
      if (frame.position !== undefined) {
        const position = parsePosition(frame.position);
        return bot && clientId && body === POSITION_LABEL && position && attachments?.length === 0 && mentions?.length === 0
          ? { t: "send", bot, tab, clientId, text: body, attachments, position } : null;
      }
      return bot && clientId && body !== null && attachments && mentions ? { t: "send", bot, tab, clientId, text: body, attachments, ...(mentions.length && { mentions }) } : null;
    }
    case "stop": {
      const clientId = text(frame.clientId, 64);
      return bot ? { t: "stop", bot, tab, ...(clientId ? { clientId } : {}) } : null;
    }
    case "send-now":
      return bot ? { t: "send-now", bot, tab } : null;
    case "tab": {
      if (!bot || tab === null) return null;
      if (frame.op === "open" || frame.op === "leave" || frame.op === "close" || frame.op === "reopen" || frame.op === "delete") return { t: "tab", op: frame.op, bot, tab };
      const title = frame.op === "rename" ? text(frame.title, TAB_TITLE_LIMIT) : null;
      return title !== null && title.trim() !== "" ? { t: "tab", op: "rename", bot, tab, title: title.trim() } : null;
    }
    case "model":
      if (!bot || !modelValue(frame.model) || !(frame.effort === null || effortValue(frame.effort))) return null;
      if (frame.harness !== undefined && !harnessId(frame.harness)) return null;
      return { t: "model", bot, tab, model: frame.model, effort: frame.effort, ...(frame.harness === undefined ? {} : { harness: frame.harness }) };
    case "harness":
      return bot && harnessId(frame.harness) ? { t: "harness", bot, harness: frame.harness } : null;
    case "alone":
      return bot && Number.isInteger(frame.hours) && (frame.hours as number) >= 0 && (frame.hours as number) <= ALONE_HOURS_LIMIT ? { t: "alone", bot, hours: frame.hours as number } : null;
    case "view":
      if (!bot || (frame.view !== "chat" && frame.view !== "terminal") || !termSize(frame.cols) || !termSize(frame.rows)) return null;
      return { t: "view", bot, tab, view: frame.view, cols: frame.cols, rows: frame.rows };
    case "make": {
      const clientId = text(frame.clientId, 64);
      const name = text(frame.name, BOT_NAME_LIMIT);
      const job = text(frame.job, BOT_ROLE_LIMIT);
      const specialty = frame.specialty === undefined ? "" : text(frame.specialty, SPECIALTY_LIMIT);
      if (specialty === null) return null;
      const provider = frame.provider === undefined ? undefined : text(frame.provider, 40);
      if (!clientId || name === null || job === null || provider === null) return null;
      if (frame.harness !== undefined && !harnessId(frame.harness)) return null;
      if (frame.avatar !== undefined && !avatarImage(frame.avatar)) return null;
      return {
        t: "make",
        clientId,
        name,
        job,
        ...(specialty.trim() && { specialty: specialty.trim() }),
        ...(provider === undefined ? {} : { provider }),
        ...(frame.harness === undefined ? {} : { harness: frame.harness }),
        ...(frame.avatar === undefined ? {} : { avatar: frame.avatar as string }),
      };
    }
    case "retry": {
      if (!bot) return null;
      if (frame.turn === undefined) return { t: "retry", bot };
      const turn = text(frame.turn, 200);
      return turn ? { t: "retry", bot, turn } : null;
    }
    case "rename": {
      const name = text(frame.name, BOT_NAME_LIMIT)?.trim();
      return bot && name ? { t: "rename", bot, name } : null;
    }
    case "order":
      if (!Array.isArray(frame.bots) || frame.bots.length > BOTS_ORDERED || !frame.bots.every((id) => text(id, 200) !== null)) return null;
      return { t: "order", bots: frame.bots };
    case "avatar":
      return bot && (frame.image === null || avatarImage(frame.image)) ? { t: "avatar", bot, image: frame.image as string | null } : null;
    case "look": {
      const seed = text(frame.seed, 64);
      return bot && seed ? { t: "look", bot, seed } : null;
    }
    case "worktree-remove": {
      const id = text(frame.id, 64);
      return bot && id ? { t: "worktree-remove", bot, id } : null;
    }
    case "delete":
      return bot ? { t: "delete", bot } : null;
    default:
      return null;
  }
}
