// The protocol between the Desk (chat's Durable Object) and a box daemon (box/) on a project Sprite, over one WebSocket
// the box dials. This file imports nothing and holds the only definition of every frame and its validation: box/
// imports it by relative path (as the relay imports the gateway's contract), so a frame changed on one side fails the
// other's typecheck, and both sides parse what they receive with the same function.
//
// Delivery: the Desk is the durable queue of turns until the box answers `accepted`; the box is the durable record of a
// turn after that (its journal). The box numbers every durable frame (`seq`) and resends what the Desk has not acked
// after a reconnect; the Desk applies frames idempotently (turn states only move forward), so a resent frame is a no-op.

export const WIRE_VERSION = 1;
export const UPDATE_CLOSE = 4010;

export const BOT_NAME_LIMIT = 40;
export const SPECIALTY_LIMIT = 160;
// A role can hold all three former fields and the two paragraph breaks between them.
export const BOT_ROLE_LIMIT = 4_000 + 2 * (64_000 + 2);
export const MEMORY_TITLE_LIMIT = 80;
export const MEMORY_TEXT_LIMIT = 1_000;

export const CODEX_SIGN_IN = "Codex could not verify the ChatGPT sign-in. Try again. If it keeps failing, reconnect ChatGPT in Global settings and select the new sign-in in Bot info.";

export function workspaceUnauthorized(message: string): boolean {
  return /workspace routing discovery unauthorized \(401\)/i.test(message);
}

/** The longest text one step a frame carries may hold. */
export const TEXT_LIMIT = 4096;

/** A Claude Code session id: the UUID the Desk chose when the session started, passed to `--session-id`. */
export type SessionId = string;

/** A turn id, stable across a device's resends: `c:<client id>` for the owner's message, `notice:<ticket or grant id>`
 * for a turn the Desk adds when an approval is decided while the session sits idle, or `connected:<message id>` for one
 * it adds when the owner makes the connection that message asks for. */
export type TurnId = string;

/** Where a turn runs on the box's one project. `fresh` starts the session (`--session-id`); otherwise it resumes
 * (`--resume`), which needs the session's transcript on this Sprite's disk: a session never leaves its Sprite. */
export interface SessionRef {
  id: SessionId;
  fresh: boolean;
  timezone?: string;
  language?: string;
  /** The harness the turn runs on. None means Claude Code. */
  harness?: HarnessId;
}

/** What a harness that was not there needs to carry on a conversation: the Desk's own log of it, oldest first, holding
 * only messages some harness already consumed. `seed`: the harness has no native session for the conversation and
 * starts one from these. `delta`: it has one, and these were said since, through another harness. The Desk cuts it to
 * HANDOFF_BUDGET_CHARS from the oldest end and counts what it cut in `omitted`. */
export interface Handoff {
  kind: "seed" | "delta";
  /** The end of another conversation, which this one belongs to and goes on beside: to know, not to carry on. */
  beside?: true;
  messages: HandoffMessage[];
  omitted: number;
  truncated?: true;
  references?: string;
}

export interface HandoffMessage {
  role: "owner" | "bot";
  text: string;
  at: number;
  /** The harness that wrote a bot message; null for the owner's, and for one no harness wrote. */
  via: HarnessId | null;
}

/** About 16k tokens, the budget t3code hands a switched provider (research.md). */
export const HANDOFF_BUDGET_CHARS = 64_000;

/** Outside content a turn carries: what someone other than the owner wrote (a Slack message, an issue). The box gives it
 * to the model fenced and labeled as information to read, never as the instruction; only a turn's `text` instructs. Kept
 * apart in the type so no code path can join the two by accident. */
export interface Information {
  /** Where it came from, as the model is told: "Slack #bugs". */
  source: string;
  author: string;
  text: string;
}

export const INFORMATION_LIMIT = 32_000;
export const INFORMATION_PER_TURN = 8;

/** `news`: only what was said since the harness last heard of them in this session. */
export interface OtherChats {
  text: string;
  news?: true;
}

export const OTHER_CHATS_LIMIT = 4_000;

/** A check is a program the bot wrote for one of its automations. The most characters it may be, print, and leave in its
 * state file for the next time. */
export const CHECK_LIMIT = 16_000;
export const CHECK_OUTPUT_LIMIT = 16_000;
export const CHECK_STATE_LIMIT = 16_000;
const CHECK_ERROR_LIMIT = 600;

/** A file in R2. The Box downloads it with its own bot token. */
export interface AttachmentRef {
  key: string;
  name: string;
  mime: string;
  size: number;
}

/** The model and reasoning effort a session runs with, as `--model`/`--effort` and Claude Code's `set_model` take them.
 * Null leaves it to Claude Code's default. */
export interface ModelChoice {
  model: string | null;
  effort: string | null;
}

export const SMALL_FILE_MAX_BYTES = 25 * 1024 * 1024;
export const FILE_MAX_BYTES = 1024 ** 3;
export const UPLOAD_PART_BYTES = 16 * 1024 * 1024;
export const ATTACHMENTS_PER_MESSAGE = 10;
export const PATH_LIMIT = 4096;
/** How many of the files it sent a box watches for changes. */
export const FILES_WATCHED = 100;

export type DeskFrame =
  /** One owner message for one session. The box injects turns of a session one at a time, in the order received.
   * `attachments` is absent when there are none, so a box that predates them reads every other turn as before. `choice`
   * is the model the session runs the turn with: the box switches a live process to it before the turn. `handoff` is
   * what the turn's harness has not seen of the conversation, absent in the common case. `unattended`: the owner asked
   * for this work to be finished without them, so nothing in it waits for a decision of theirs. */
  | { t: "turn"; turn: TurnId; session: SessionRef; text: string; attachments?: AttachmentRef[]; choice?: ModelChoice; handoff?: Handoff; info?: Information[]; others?: OtherChats; connectors?: string[]; rev?: number; unattended?: true }
  /** Offer a waiting message to the running turn. It stays as it is until the box confirms it with steered. `unattended`:
   * once read, the turn goes on without the owner, or no longer does. */
  | { t: "steer"; turn: TurnId; target: TurnId; session: SessionId; text: string; choice: ModelChoice; attachments?: AttachmentRef[]; unattended?: boolean }
  /** The owner does not wait for the running turn's next step: it reads `turns` now, or ends so that they run next. Only
   * for a box with the `steer-now` cap, which also takes more than one offer at a time. */
  | { t: "steer-now"; session: SessionId; target: TurnId; turns: TurnId[] }
  /** The owner picked another model or effort while the session works, which goes on with it as soon as its agent can. Only for a
   * box with the `choice` cap. */
  | { t: "choice"; session: SessionId; choice: ModelChoice }
  | { t: "warm"; session: SessionRef }
  | { t: "sync"; rev: number }
  /** Stop the session's running turn now (the owner's Stop): its process is ended; the transcript stays resumable. */
  | { t: "stop"; session: SessionId }
  /** The owner closed the session's tab: end its process once it has nothing left to do. The session resumes on its next
   * turn. Sent only to a box with the `release` cap. */
  | { t: "release"; session: SessionId }
  /** The machine sleeps next, unless work comes first: get ready to wake quickly, then say `rested`. Sent only to a box
   * with the `rest` cap. */
  | { t: "rest" }
  /** Durable frames up to `seq` arrived; the box may forget them. */
  | { t: "ack"; seq: number }
  /** The answer to `hello`: the Desk's view of the plan's usage limit, so a box does not start turns into it. `caps`
   * names what this Desk does: `pool` when the gateway's machine pool holds the Sprite's keep-awake lease from the
   * Desk's reports, so the box stops holding its own; `resumed` when it answers a hello that says so. `open`: the
   * turns the Desk holds as accepted or started here, so a box that never journaled one (its Sprite replaced, or its
   * disk lost) can say so with `forgotten`. */
  | { t: "welcome"; limitedUntil: number | null; caps?: string[]; open?: TurnId[] }
  /** The land relay has work for a repository this box holds: run the land runner's drain. */
  | { t: "land" }
  /** The owner's Stop: end every land agent the drain runs, as `land.py runner stop` does. */
  | { t: "land-stop" }
  /** The owner saved the library (the global AGENTS.md and the skills) at `commit`: bring this Sprite up to it. Sent on
   * every save and every link open, so a Sprite asleep for the save catches up when it wakes. */
  | { t: "library"; commit: string }
  /** Open the session in a terminal: release its headless process, run the harness's own TUI on the same native session
   * in a PTY, and dial the Terminal at `ticket`. Sent again on every link open while the session's writer is the
   * terminal and it has not been detached; a box already running that ticket ignores it. `choice` is the model the
   * conversation runs on in the chat, so the TUI runs on it too. */
  | { t: "attach"; session: SessionRef; ticket: string; writerEpoch: number; cols: number; rows: number; choice?: ModelChoice; standalone?: true }
  /** The terminal ended: end the TUI, then send what was said in it as `backfill` pages. Sent again on every link open
   * until the last page is committed. */
  | { t: "detach"; session: SessionId; writerEpoch: number }
  /** A backfill page did not follow the Desk's cursor: page again from `after`. */
  | { t: "resend"; session: SessionId; writerEpoch: number; after: string | null }
  /** Look at an ability's setup on this machine: find its targets, judge its steps, and answer with `setup`. `run` runs
   * every step that can run now, for `target` alone when it names one. Sent only to a box with the `setup` cap. */
  | { t: "setup"; ability: string; target: string | null; run: boolean }
  /** Run an automation's check: `script`, with the `state` it left last time and, for a rule, the event that set it off.
   * Sent only to a box with the `check` cap, and again after each hello until `checked` answers `id`. */
  | { t: "check"; id: string; script: string; state: string; event?: string; timezone?: string }
  /** The owner opened a link to a file of the workspace: upload the file for ask `id`, or answer `file` with why not.
   * Sent only to a box with the `files` cap. */
  | { t: "file"; id: string; path: string }
  /** The owner opened this machine's screen: dial the Screen at `ticket`, which carries it to them. Sent only to a box
   * with the `screen` cap. */
  | ({ t: "screen"; ticket: string } & Locale)
  /** What the owner's computers lend this bot (Lent), and what of that can be had now. Sent on every link open and every
   * change, only to a box with the `companion` cap. */
  | { t: "companion"; lends: Lent[]; here: Lent[] }
  /** The answer to the box's `companion`: the Companion to dial, or null when no computer that lends it is there. */
  | { t: "companion-link"; wants: Lent; ticket: string | null }
  /** The owner deletes a worktree, with what is only in it. Sent only to a box with the `worktrees` cap, and again after
   * each hello until a `worktrees` answers it. */
  | { t: "worktree-remove"; id: string };

/** What an owner can lend their bots from the computer in front of them: its internet connection, and a Chrome for each
 * bot that runs there. */
export type Lent = (typeof LENT)[number];
const LENT = ["network", "chrome"] as const;

/** One message said in a terminal, as the harness's transcript has it. `id` is the harness's own. */
export interface BackfillMessage {
  id: string;
  role: "owner" | "bot";
  text: string;
  at: number;
}

export const BACKFILL_PAGE = 100;
export const TERMINAL_SIZE_LIMIT = 1000;
/** How long a terminal waits for a side that dropped to dial its ticket again. */
export const TERMINAL_REDIAL_MS = 5 * 60_000;
/** The text frame a Terminal sends the box when a device joins: its TUI draws the whole screen again for that device. */
export const TERMINAL_REDRAW = '{"redraw":true}';
export const TERMINAL_READY = '{"ready":true}';
export const TERMINAL_WAIT = '{"ready":false}';

/** The text frames beside a Screen's VNC. To the box: the owner's device is there, and what fits it (`ScreenDevice`). To
 * the device: this machine still gets its desktop, which takes about a minute once, and VNC comes next. */
export const SCREEN_PAIRED = '{"paired":true}';
/** To the box of any pair of sockets (pairing.ts): the other side is there. */
export const PAIRED = SCREEN_PAIRED;
/** Between a box and its owner's computer: whether the other is still there, where a connection says nothing for long. */
export const COMPANION_PING = "ping";
export const COMPANION_PONG = "pong";
export const SCREEN_INSTALLING = '{"installing":true}';
export const SCREEN_READY = '{"ready":true}';
/** How a box closes a Screen: nobody used it for a while, or it could not be shown and the reason says why. */
export const SCREEN_IDLE = "idle";
/** To the device: a page on the screen is of a site that opens only through the owner's computer, which is not there. */
export const screenWaits = (site: string | null) => JSON.stringify({ waits: site });
export function screenWaiting(data: unknown): string | null | undefined {
  if (typeof data !== "string" || !data.startsWith('{"waits":')) return undefined;
  const { waits } = JSON.parse(data) as { waits: unknown };
  return typeof waits === "string" ? waits : null;
}
export const SCREEN_FAILED = 4000;

/** Where the owner is, and what they read: `Asia/Taipei` and `zh-TW`. */
export interface Locale {
  timezone?: string;
  language?: string;
}

/** In the points that programs lay themselves out in. A device with a dense screen asks for `scale` 2: twice as many
 * pixels each way. */
export interface ScreenSize {
  width: number;
  height: number;
  scale: 1 | 2;
}

/** What the bot's programs run at while no owner's device asks for another. */
export const SCREEN_SIZE: ScreenSize = { width: 1280, height: 800, scale: 1 };

/** The most pixels a side of a screen may have. */
const SCREEN_SIDE = 3840;

/** The most text one paste puts on the screen. */
export const SCREEN_TEXT_LIMIT = 100_000;

/** What the owner typed or pasted that no key stands for, such as Chinese. */
export function screenText(frame: string): string | null {
  const text = record(frame)?.text;
  return typeof text === "string" && text !== "" && text.length <= SCREEN_TEXT_LIMIT ? text : null;
}

/** What a device says of itself, in one frame, since a Screen keeps the last one for a machine that still wakes. */
export interface ScreenDevice extends ScreenSize {
  /** It shows H.264. */
  video: boolean;
}

export function screenDevice(text: string): ScreenDevice | null {
  const f = record(text);
  const scale = f?.scale === 2 ? 2 : 1;
  const side = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 320 && n * scale <= SCREEN_SIDE;
  return side(f?.width) && side(f.height) ? { width: f.width, height: f.height, scale, video: f.video === true } : null;
}

/** One step of a turn, as the box saw it in the harness's stream: the bot's words, a tool call (`id` ties it to its
 * result; `detail` is its input as the owner reads it), or a tool call's output. A harness that knows says whether its words
 * are an `answer`. Boxes from before transcripts send tools with neither `id` nor `detail`, and no results. */
export type Step =
  | { kind: "text"; text: string; answer?: boolean }
  | { kind: "tool"; name: string; summary: string; id?: string; detail?: string }
  | { kind: "result"; id: string; text: string; failed: boolean };

/** The most of a tool call's input or output a step carries. */
export const DETAIL_LIMIT = 2000;

export type Outcome = { nativeUnavailable?: true } & (
  | { kind: "done" }
  | { kind: "error"; message: string; reason?: "memory" }
  | { kind: "native-required" }
  /** Ended by the owner's Stop, or, as only the Desk knows, `by` a message to make room for one they sent now. */
  | { kind: "stopped"; by?: "message" }
  /** The box restarted or the process died mid-turn. `lost` means the machine no longer knows the turn. */
  | { kind: "interrupted"; lost?: true }
  /** Claude Code refused the session because it is open elsewhere on this Sprite (the owner's terminal). */
  | { kind: "in-terminal" }
  /** The subscription's usage limit; `until` when Claude Code said when it resets. */
  | { kind: "limited"; until: number | null }
);

export const NATIVE_CONTINUATION = "An interaction in this turn needs the native terminal. Open it to review the session and continue.";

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

export interface BoxTiming {
  process: "cold" | "prewarmed" | "reused";
  intakeMs: number;
  startedMs: number | null;
  firstTextMs: number | null;
  firstToolMs: number | null;
  completeMs: number;
}

function boxTiming(value: unknown): BoxTiming | null {
  const t = object(value);
  if (!t || (t.process !== "cold" && t.process !== "prewarmed" && t.process !== "reused")) return null;
  const { intakeMs, startedMs, firstTextMs, firstToolMs, completeMs } = t;
  if (!count(completeMs) || completeMs > 86_400_000 || !count(intakeMs) || intakeMs > completeMs) return null;
  const phase = (ms: unknown): ms is number | null => ms === null || (count(ms) && ms >= intakeMs && ms <= completeMs);
  if (!phase(startedMs) || !phase(firstTextMs) || !phase(firstToolMs)) return null;
  return { process: t.process, intakeMs, startedMs, firstTextMs, firstToolMs, completeMs };
}

/** What keeps a box at work: a session's turn or background task, the land drain, a library or settings sync, a check. */
export const BUSY_REASONS = ["session", "land", "library", "settings", "check"] as const;
export type BusyReason = (typeof BUSY_REASONS)[number];

/** Why the model of a turn does not answer: nothing gets through to it, or it takes no more requests for now. */
export const STALLS = ["unreachable", "busy"] as const;
export type Stall = (typeof STALLS)[number];

export const STEP_STATES = ["done", "todo", "running", "failed", "waiting", "skipped"] as const;
export type StepState = (typeof STEP_STATES)[number];

/** One row of a setup report: a step, for one target when it runs per target. */
export interface SetupRow {
  step: string;
  target: string | null;
  state: StepState;
  detail: string | null;
}

/** What a box last found of an ability's setup (spec/ability.md, Setup): the targets on the machine, and the state of
 * each step it judges. */
export interface SetupReport {
  at: number;
  targets: Record<string, { id: string; label: string }[]>;
  rows: SetupRow[];
}

/** A folder with one change to a repository (a git worktree), as its box sees it. */
export interface WorktreeReport {
  id: string;
  /** The repository's shared folder, from the workspace. */
  repo: string;
  /** Its own folder's name. */
  name: string;
  /** Null while no branch is checked out in it. */
  branch: string | null;
  /** The conversation that has it, which is the last that asked for it. */
  session: SessionId;
  usedAt: number;
  /** How many things are only in it: files, and repositories inside it with commits of their own. */
  changes: number;
  /** The draft of it that anyone with the link can open, since when and until when. */
  preview: { url: string; at: number; until: number } | null;
}

export const WORKTREES_LIMIT = 100;

export type BoxFrame =
  /** First frame on every connection. `project` is the bot this Sprite runs (its id in the client),
   * `sprite` the Sprite this box runs on, and `url` its own HTTP URL, refused unless it is the doorbell the Desk
   * derives; `hot` lists sessions with a live process (a turn to them starts without a spawn). `rev` is the settings
   * revision it runs: a box that is current gets its turns at once, without a `sync` round trip. `resumed`: the
   * machine just resumed and no doorbell has rung yet; a Desk that did not ask for the machine closes the link
   * `sleeping`, as a preview or a shell can resume it too. */
  | { t: "hello"; v: number; project: string; sprite: string; url: string; hot: SessionId[]; repos: RepoSlug[]; caps?: string[]; harnesses?: HarnessId[]; rev?: number; resumed?: true }
  | { t: "synced"; rev: number; ok: boolean; detail: string | null }
  | { t: "accepted"; seq: number; turn: TurnId }
  | { t: "steered"; seq: number; turn: TurnId; target: TurnId; session: SessionId; at: number }
  /** Not durable: the turn's harness has no native session for the conversation here and the turn carries no seed.
   * The box took nothing; the Desk sends the turn again with one. */
  | { t: "reseed"; turn: TurnId }
  /** Not durable: turns the welcome named as open that this box's journal does not know, so nothing here will ever
   * finish them. Sent again after the next welcome if lost. */
  | { t: "forgotten"; turns: TurnId[] }
  /** Not durable: where the session is held now. `terminal`: the TUI runs and dialed its ticket. `chat`: an attach was
   * refused (`reason` says why to the owner), or the backfill finished. */
  | { t: "view"; session: SessionId; writerEpoch: number; view: "chat" | "terminal"; reason: string | null }
  /** Not durable: the model the terminal's TUI went to, by its `/model` or a reply on it, as the harness names it there
   * ("Sonnet 5.5", "claude-sonnet-5-5", "gpt-6.2-astra"). Sent on each change; a lost one is overtaken by the next. */
  | { t: "switched"; session: SessionId; writerEpoch: number; model: string }
  /** Durable, and acked only once committed: one page of what was said in the terminal, after the native message
   * `after` (null: the first page of this epoch), through `cursor`. The box sends the next page only after the ack;
   * the last page has `more: false` and returns the session to the chat. */
  | { t: "backfill"; seq: number; session: SessionId; harness: HarnessId; writerEpoch: number; after: string | null; cursor: string | null; more: boolean; messages: BackfillMessage[] }
  /** Claude Code took the turn: it echoed the message back (`--replay-user-messages`). The owner's "it started" signal.
   * `own`: a turn Claude Code started itself, when a background task it ran ended, which the Desk makes as it starts; a
   * Desk that does not know the field acks it like any turn it does not know. */
  | { t: "started"; seq: number; turn: TurnId; session: SessionId; at: number; own?: true }
  /** Not durable: lost on a dropped link, superseded by the next one. */
  | { t: "progress"; turn: TurnId; steps: Step[] }
  /** Not durable: the reply being written, the whole of the current assistant message so far, at most every 100 ms. */
  | { t: "delta"; turn: TurnId; text: string }
  /** Not durable: every turn whose model does not answer now, sent on each change and link open. Its machine goes on
   * asking by itself. */
  | { t: "stalled"; turns: Record<TurnId, Stall> }
  | { t: "finished"; seq: number; turn: TurnId; outcome: Outcome; reply: string; usage: TurnUsage | null; at: number; timing?: BoxTiming }
  /** The box closes the link on purpose (its hold policy), so the Desk rings the doorbell next time instead of waiting. */
  | { t: "leaving" }
  /** Something here wants to reach the owner's computer for what it lends. The Desk answers with `companion-link`. */
  | { t: "companion"; wants: Lent }
  | { t: "renew"; token: string }
  | { t: "retire" }
  /** Current work on every change and after each welcome, including before the pool takes over the lease. */
  | { t: "busy"; why: BusyReason[] }
  /** Not durable: the answer to `rest`. The machine is as ready to sleep as it gets, or work came. `files`: the paths of
   * those it sent the owner that are still as it sent them. `restartable`: a
   * restart of the machine would end nothing the bot left running there. */
  | { t: "rested"; restartable?: true; files?: string[] }
  /** Not durable: the slash commands Claude Code offers on this Sprite, its skills with their descriptions, sent when
   * they change and on every link open. */
  | { t: "commands"; commands: Command[] }
  /** Not durable: the models Claude Code on this Sprite offers, as its `/model` lists them, sent once known and on every
   * link open. */
  /** The models a harness offers; none named means Claude Code, as boxes before Codex sent. */
  | { t: "models"; models: ModelOption[]; harness?: HarnessId }
  /** Not durable: whether this Sprite holds the library at `commit` now; `detail` says why not. */
  | { t: "library"; commit: string; ok: boolean; detail: string | null }
  /** The bot asks the owner something mid-turn (its `ask_user` tool): a card with the options to tap, and a push.
   * `context` is what the owner needs to know to answer, in Markdown. What they have to do first waits on the bot's
   * `screen`, or in its `chrome` on their own computer. */
  | { t: "ask"; seq: number; turn: TurnId; question: string; context?: string; options: string[]; multi: boolean; screen?: true; chrome?: true; share?: ShareKind }
  /** The bot needs the owner and goes on working (its `notify_user` tool): a note in its chat, and a push. */
  | { t: "notify"; seq: number; turn: TurnId; text: string }
  /** One owner-visible event of the land runner's drain, a note in the bot's chat. `id` is the event's own, so a frame
   * sent again after a reconnect is shown once. `session`: the pull request merged, and this session landed it and
   * waits, so the note is also a turn for it. */
  | { t: "landed"; seq: number; id: string; pr: string; text: string; session?: SessionId }
  /** What an ability's setup is on this machine now. */
  | { t: "setup"; ability: string; report: SetupReport }
  /** Not durable: why this machine cannot send the file ask `id` wants. */
  | { t: "file"; id: string; error: string }
  /** Not durable: what check `id` printed, and the state it left for the next time. One that failed left none: `error`
   * says how in the box's own words, and `output` is the end of what it printed, its errors last. */
  | { t: "checked"; id: string; output: string; state: string; error?: undefined }
  | { t: "checked"; id: string; output: string; error: string }
  /** Not durable: every worktree on this machine, sent on each change and on every link open. `removal`: the id of the
   * `worktree-remove` it answers, which stays after all where the list still has it. */
  | { t: "worktrees"; list: WorktreeReport[]; removal?: string }
  /** A setup step only the bot can do: open a tab titled `title` and run `text` there as a turn. */
  | { t: "setup-turn"; ability: string; step: string; target: string | null; title: string; text: string };

export type RepoSlug = string;

/** The most open turns a welcome names, and a forgotten frame answers. */
export const OPEN_TURNS_LIMIT = 500;

/** A slash command the owner can type, `/name`: a skill, or one of Claude Code's own. */
export interface Command {
  name: string;
  description: string;
}

export const COMMANDS_LIMIT = 1500;
export const COMMAND_DESCRIPTION_LIMIT = 300;
const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,79}$/;

function commands(value: unknown): Command[] | null {
  if (!Array.isArray(value) || value.length > COMMANDS_LIMIT) return null;
  const out: Command[] = [];
  for (const item of value) {
    const c = object(item);
    if (!c || typeof c.name !== "string" || !COMMAND_NAME.test(c.name) || typeof c.description !== "string") return null;
    out.push({ name: c.name, description: cut(c.description, COMMAND_DESCRIPTION_LIMIT) });
  }
  return out;
}

/** The coding agents a bot can run its conversations on. */
export const HARNESSES = ["claude", "codex"] as const;
export type HarnessId = (typeof HARNESSES)[number];
export const HARNESS_NAMES: Record<HarnessId, string> = { claude: "Claude Code", codex: "Codex" };

/** A model the owner can pick, as Claude Code's `/model` lists it. `value` is what `--model` takes ("default", "opus",
 * a full model id); `efforts` are the reasoning efforts it takes, none when it takes no effort setting. */
/** The model value Claude Code's own default goes by in its list. */
export const DEFAULT_MODEL = "default";

export interface ModelOption {
  value: string;
  name: string;
  description: string;
  efforts: string[];
}

export const MODELS_LIMIT = 40;
const MODEL_TEXT_LIMIT = 200;
const MODEL_VALUE = /^[A-Za-z0-9][A-Za-z0-9.:_\[\]-]{0,79}$/;
const EFFORT = /^[a-z]{1,20}$/;

export function modelValue(value: unknown): value is string {
  return typeof value === "string" && MODEL_VALUE.test(value);
}

export function effortValue(value: unknown): value is string {
  return typeof value === "string" && EFFORT.test(value);
}

export function modelChoice(value: unknown): ModelChoice | null {
  const v = object(value);
  if (!v || !(v.model === null || modelValue(v.model)) || !(v.effort === null || effortValue(v.effort))) return null;
  return { model: v.model, effort: v.effort };
}

export function models(value: unknown): ModelOption[] | null {
  if (!Array.isArray(value) || value.length > MODELS_LIMIT) return null;
  const out: ModelOption[] = [];
  for (const item of value) {
    const m = object(item);
    if (!m || !modelValue(m.value) || typeof m.name !== "string" || typeof m.description !== "string") return null;
    if (!Array.isArray(m.efforts) || m.efforts.length > 10 || !m.efforts.every(effortValue)) return null;
    out.push({ value: m.value, name: cut(m.name, MODEL_TEXT_LIMIT), description: cut(m.description, MODEL_TEXT_LIMIT), efforts: m.efforts as string[] });
  }
  return out;
}

export const REPOS_LIMIT = 50;
const REPO = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
const PR = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]{0,9}$/;

/** The repositories a hello names, lowercase; [] when it names none (a box from before land work); null when malformed. */
function repos(value: unknown): RepoSlug[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > REPOS_LIMIT) return null;
  const slugs = value.map((v) => (typeof v === "string" ? v.toLowerCase() : ""));
  return slugs.every((s) => REPO.test(s)) ? [...new Set(slugs)] : null;
}

export type DurableBoxFrame = Extract<BoxFrame, { seq: number }>;
export type TurnFrame = Extract<DurableBoxFrame, { t: "accepted" | "started" | "finished" }>;

export const QUESTION_LIMIT = 2000;
export const CONTEXT_LIMIT = 8000;
export const OPTIONS_LIMIT = 8;
export const SHARE_KINDS = ["location", "photo", "files"] as const;
export type ShareKind = (typeof SHARE_KINDS)[number];

export function shareKind(value: unknown): value is ShareKind {
  return SHARE_KINDS.some(kind => kind === value);
}

export const BUCKY_TOOLS = ["read_conversation", "search_context", "list_settings", "change_setting", "undo_change", "setup", "show_card", "update_card", "request_connector", "call_connector", "storage", "batch_read", "log_activity", "report_condition", "finish_silently", "notify_finished"] as const;
export type BuckyTool = (typeof BUCKY_TOOLS)[number];

/** One call of the bot's own `bucky` tools, as its box relays it to `POST /v1/box/change`. `id` is the MCP call's id,
 * unique within `turn`, so a retried call makes one change. `args` are the model's, unparsed: the Desk parses them. */
export interface BuckyCall {
  id: string;
  turn: TurnId | null;
  tool: BuckyTool;
  args: unknown;
}

/** Lets the turn that asked read one of the owner's large files. `deadline`: only a box from before large files had no
 * time limit goes by it, and refuses a grant without one. */
export type FileGrant = { token: string; deadline: number };

export interface BuckyAnswer {
  ok: boolean;
  text: string;
  attachment?: AttachmentRef;
  fileGrant?: FileGrant;
}
export const OPTION_LIMIT = 200;

const ID_LIMIT = 200;
const STEPS_LIMIT = 40;
const SUMMARY_LIMIT = 200;

type Fields = Record<string, unknown>;

function object(value: unknown): Fields | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : null;
}

function record(data: string): Fields | null {
  try {
    return object(JSON.parse(data));
  } catch {
    return null;
  }
}

/** Every ref well formed and at most ATTACHMENTS_PER_MESSAGE of them, or null. */
export function attachmentRefs(value: unknown, maxBytes = SMALL_FILE_MAX_BYTES): AttachmentRef[] | null {
  if (!Array.isArray(value) || value.length > ATTACHMENTS_PER_MESSAGE) return null;
  const refs: AttachmentRef[] = [];
  for (const item of value) {
    const a = object(item);
    if (!a) return null;
    const { key, name, mime, size } = a;
    if (typeof key !== "string" || !/^(?:att|files\/a[a-z2-7]{15})\/[a-z0-9-]+\/[0-9a-f-]{36}\/[^/]{1,120}$/.test(key)) return null;
    if (typeof name !== "string" || name.length === 0 || name.length > 120 || typeof mime !== "string" || mime.length > 100) return null;
    if (!count(size) || size > maxBytes) return null;
    refs.push({ key, name, mime, size });
  }
  return refs;
}

const ABILITY_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const TARGET_LIMIT = 400;
const TARGETS_LIMIT = 200;
const ROWS_LIMIT = 2000;
const SETUP_DETAIL_LIMIT = 600;
const SETUP_TEXT_LIMIT = 4000;
const TAB_TITLE_LIMIT = 80;

function abilityId(value: unknown): value is string {
  return typeof value === "string" && ABILITY_ID.test(value);
}

function target(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= TARGET_LIMIT;
}

function setupReport(value: unknown): SetupReport | null {
  const r = object(value);
  const kinds = r && object(r.targets);
  if (!r || !kinds || !count(r.at) || !Array.isArray(r.rows) || r.rows.length > ROWS_LIMIT) return null;
  const targets: SetupReport["targets"] = {};
  for (const [kind, list] of Object.entries(kinds)) {
    if (!/^[a-z][a-zA-Z0-9]{0,39}$/.test(kind) || !Array.isArray(list) || list.length > TARGETS_LIMIT) return null;
    const found = list.map((t) => object(t)).map((t) => (t && target(t.id) && typeof t.label === "string" ? { id: t.id, label: cut(t.label, TARGET_LIMIT) } : null));
    if (found.some((t) => t === null)) return null;
    targets[kind] = found as { id: string; label: string }[];
  }
  const rows: SetupRow[] = [];
  for (const raw of r.rows) {
    const row = object(raw);
    if (!row || !abilityId(row.step) || !(row.target === null || target(row.target)) || !(STEP_STATES as readonly unknown[]).includes(row.state)) return null;
    if (!(row.detail === null || typeof row.detail === "string")) return null;
    rows.push({ step: row.step, target: row.target as string | null, state: row.state as StepState, detail: row.detail === null ? null : cut(row.detail as string, SETUP_DETAIL_LIMIT) });
  }
  return { at: r.at, targets, rows };
}

function worktree(value: unknown): WorktreeReport | null {
  const w = object(value);
  const named = (name: unknown): name is string => typeof name === "string" && name !== "";
  if (!w || !id(w.id) || !named(w.repo) || !named(w.name) || !(w.branch === null || named(w.branch)) || !id(w.session) || !finite(w.usedAt) || !count(w.changes)) return null;
  const draft = object(w.preview);
  const open = draft !== null && typeof draft.url === "string" && URL.canParse(draft.url) && new URL(draft.url).protocol === "https:" && finite(draft.at) && finite(draft.until);
  if (w.preview !== null && !open) return null;
  return {
    id: w.id, repo: cut(w.repo, SUMMARY_LIMIT), name: cut(w.name, SUMMARY_LIMIT), branch: w.branch === null ? null : cut(w.branch, SUMMARY_LIMIT), session: w.session,
    usedAt: w.usedAt, changes: w.changes, preview: open ? { url: draft.url as string, at: draft.at as number, until: draft.until as number } : null,
  };
}

function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= ID_LIMIT;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function ticket(value: unknown, kind: "tt" | "ts" | "tc" = "tt"): value is string {
  return typeof value === "string" && value.startsWith(kind) && /^t[tsc]_[A-Za-z0-9_-]{22}$/.test(value);
}

/** What an owner lends, or null for anything that is not a list. What this version does not know of is left out. */
export function lent(value: unknown): Lent[] | null {
  return Array.isArray(value) ? LENT.filter((what) => value.includes(what)) : null;
}

function size(value: unknown): value is number {
  return count(value) && value > 0 && value <= TERMINAL_SIZE_LIMIT;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** `text` within `limit`, never ending in half a character: a model's API refuses one. */
export function cut(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

/** Where `reply` last holds a text step's words as a passage of its own, or null. The wire clips a long one, which then
 * goes on to the reply's end. */
export function passageIn(reply: string, text: string): { from: number; to: number } | null {
  const clipped = text.length === TEXT_LIMIT && text.endsWith("…");
  const passage = clipped ? text.slice(0, -1).trimStart() : text.trim();
  const end = reply.trimEnd().length;
  if (!passage) return null;
  for (let from = reply.lastIndexOf(passage); from >= 0; from = from ? reply.lastIndexOf(passage, from - 1) : -1) {
    const to = clipped ? end : from + passage.length;
    const begins = reply.endsWith("\n\n", from) || !reply.slice(0, from).trim();
    if (begins && (to === end || reply.startsWith("\n\n", to))) return { from, to };
  }
  return null;
}

export function harnessId(value: unknown): value is HarnessId {
  return (HARNESSES as readonly unknown[]).includes(value);
}

export function validTimezone(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64 || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function validLanguage(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 35) return false;
  try {
    return Intl.getCanonicalLocales(value).length === 1;
  } catch {
    return false;
  }
}

/** What of a frame says where the owner is and what they read. */
export function locale(frame: { timezone?: unknown; language?: unknown }): Locale {
  return { ...(validTimezone(frame.timezone) ? { timezone: frame.timezone } : {}), ...(validLanguage(frame.language) ? { language: frame.language } : {}) };
}

export function sessionRef(value: unknown): SessionRef | null {
  const v = object(value);
  if (!v || !id(v.id) || typeof v.fresh !== "boolean") return null;
  if (v.harness !== undefined && !harnessId(v.harness)) return null;
  return { id: v.id, fresh: v.fresh, ...(v.harness === undefined ? {} : { harness: v.harness }), ...locale(v) };
}

/** The information a turn carries, or null when any of it is malformed or there is too much. */
export function information(value: unknown): Information[] | null {
  if (!Array.isArray(value) || value.length > INFORMATION_PER_TURN) return null;
  const out: Information[] = [];
  for (const v of value) {
    if (typeof v !== "object" || v === null) return null;
    const { source, author, text } = v as Record<string, unknown>;
    if (typeof source !== "string" || typeof author !== "string" || typeof text !== "string" || source.length > 200 || author.length > 200 || text.length > INFORMATION_LIMIT) return null;
    out.push({ source, author, text });
  }
  return out;
}

function otherChats(value: unknown): OtherChats | null {
  const v = object(value);
  if (!v || typeof v.text !== "string" || v.text.length > OTHER_CHATS_LIMIT) return null;
  return { text: v.text, ...(v.news === true ? { news: true } : {}) };
}

function handoff(value: unknown): Handoff | null {
  const v = object(value);
  if (!v || (v.kind !== "seed" && v.kind !== "delta") || !count(v.omitted) || !Array.isArray(v.messages)) return null;
  const messages: HandoffMessage[] = [];
  for (const item of v.messages) {
    const m = object(item);
    if (!m || (m.role !== "owner" && m.role !== "bot") || typeof m.text !== "string" || !finite(m.at)) return null;
    if (m.via !== null && !harnessId(m.via)) return null;
    messages.push({ role: m.role, text: cut(m.text, HANDOFF_BUDGET_CHARS), at: m.at, via: m.via });
  }
  return {
    kind: v.kind, messages, omitted: v.omitted,
    ...(v.beside === true ? { beside: true } : {}),
    ...(v.truncated === true ? { truncated: true } : {}),
    ...(typeof v.references === "string" && v.references ? { references: cut(v.references, HANDOFF_BUDGET_CHARS) } : {}),
  };
}

function step(value: unknown): Step | null {
  const v = object(value);
  if (v?.kind === "text" && typeof v.text === "string") return { kind: "text", text: cut(v.text, TEXT_LIMIT), ...(typeof v.answer === "boolean" && { answer: v.answer }) };
  if (v?.kind === "tool" && typeof v.name === "string" && typeof v.summary === "string") {
    if ((v.id !== undefined && !id(v.id)) || (v.detail !== undefined && typeof v.detail !== "string")) return null;
    return {
      kind: "tool",
      name: cut(v.name, SUMMARY_LIMIT),
      summary: cut(v.summary, SUMMARY_LIMIT),
      ...(v.id === undefined ? {} : { id: v.id }),
      ...(v.detail === undefined ? {} : { detail: cut(v.detail, DETAIL_LIMIT) }),
    };
  }
  if (v?.kind === "result" && id(v.id) && typeof v.text === "string" && typeof v.failed === "boolean") {
    return { kind: "result", id: v.id, text: cut(v.text, DETAIL_LIMIT), failed: v.failed };
  }
  return null;
}

function outcome(value: unknown): Outcome | null {
  const v = object(value);
  const notice = v?.nativeUnavailable === true ? { nativeUnavailable: true as const } : {};
  switch (v?.kind) {
    case "interrupted":
      return { kind: "interrupted", ...(v.lost === true ? { lost: true } : {}), ...notice };
    case "done":
      return { kind: "done", ...notice };
    case "stopped":
    case "in-terminal":
    case "native-required":
      return { kind: v.kind };
    case "error":
      return typeof v.message === "string" ? { kind: "error", message: cut(v.message, TEXT_LIMIT), ...(v.reason === "memory" ? { reason: v.reason } : {}), ...notice } : null;
    case "limited":
      return v.until === null || finite(v.until) ? { kind: "limited", until: v.until } : null;
    default:
      return null;
  }
}

const USAGE_KEYS = ["apiEquivalentUsd", "inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "durationMs"] as const;

/** A TurnUsage, null for none, or undefined when the value is malformed. */
function usage(value: unknown): TurnUsage | null | undefined {
  if (value === null) return null;
  const v = object(value);
  if (!v || !USAGE_KEYS.every((k) => finite(v[k]))) return undefined;
  return Object.fromEntries(USAGE_KEYS.map((k) => [k, v[k]])) as unknown as TurnUsage;
}

/** Parse a frame the Desk sent, or null for anything that is not one. The box trusts nothing it did not parse here. */
export const LIBRARY_DETAIL_LIMIT = 600;

export function commitId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

export function parseDeskFrame(data: string): DeskFrame | null {
  const f = record(data);
  switch (f?.t) {
    case "warm": {
      const session = sessionRef(f.session);
      return session ? { t: "warm", session } : null;
    }
    case "steer": {
      const choice = modelChoice(f.choice);
      const attachments = f.attachments === undefined ? [] : attachmentRefs(f.attachments);
      if (!id(f.session) || !id(f.turn) || !id(f.target) || f.target === f.turn || typeof f.text !== "string" || !choice || !attachments) return null;
      return { t: "steer", turn: f.turn, target: f.target, session: f.session, text: f.text, choice, ...(attachments.length ? { attachments } : {}), ...(typeof f.unattended === "boolean" ? { unattended: f.unattended } : {}) };
    }
    case "choice": {
      const choice = modelChoice(f.choice);
      return id(f.session) && choice ? { t: "choice", session: f.session, choice } : null;
    }
    case "steer-now":
      return id(f.session) && id(f.target) && Array.isArray(f.turns) && f.turns.length > 0 && f.turns.every(id) ? { t: "steer-now", session: f.session, target: f.target, turns: f.turns } : null;
    case "turn": {
      const session = sessionRef(f.session);
      if (!id(f.turn) || !session || typeof f.text !== "string") return null;
      const attachments = f.attachments === undefined ? [] : attachmentRefs(f.attachments);
      const choice = f.choice === undefined ? undefined : modelChoice(f.choice);
      const passed = f.handoff === undefined ? undefined : handoff(f.handoff);
      const info = f.info === undefined ? [] : information(f.info);
      const others = otherChats(f.others);
      if (!attachments || choice === null || passed === null || !info || (f.rev !== undefined && !count(f.rev))) return null;
      return {
        t: "turn",
        turn: f.turn,
        session,
        text: f.text,
        ...(attachments.length ? { attachments } : {}),
        ...(choice ? { choice } : {}),
        ...(passed ? { handoff: passed } : {}),
        ...(info.length ? { info } : {}),
        ...(others ? { others } : {}),
        ...(Array.isArray(f.connectors) && f.connectors.every((c) => typeof c === "string" && /^[a-z0-9-]+(:[a-z0-9-]+)?$/.test(c)) ? { connectors: f.connectors } : {}),
        ...(count(f.rev) ? { rev: f.rev } : {}),
        ...(f.unattended === true ? { unattended: true } : {}),
      };
    }
    case "sync":
      return count(f.rev) ? { t: "sync", rev: f.rev } : null;
    case "stop":
      return id(f.session) ? { t: "stop", session: f.session } : null;
    case "release":
      return id(f.session) ? { t: "release", session: f.session } : null;
    case "rest":
      return { t: "rest" };
    case "ack":
      return count(f.seq) ? { t: "ack", seq: f.seq } : null;
    case "welcome":
      if (!(f.limitedUntil === null || finite(f.limitedUntil))) return null;
      return {
        t: "welcome",
        limitedUntil: f.limitedUntil,
        ...(Array.isArray(f.caps) ? { caps: f.caps.filter((c): c is string => typeof c === "string") } : {}),
        ...(Array.isArray(f.open) ? { open: f.open.filter(id).slice(0, OPEN_TURNS_LIMIT) } : {}),
      };
    case "land":
      return { t: "land" };
    case "land-stop":
      return { t: "land-stop" };
    case "library":
      return commitId(f.commit) ? { t: "library", commit: f.commit } : null;
    case "file":
      return id(f.id) && typeof f.path === "string" && f.path !== "" && f.path.length <= PATH_LIMIT ? { t: "file", id: f.id, path: f.path } : null;
    case "setup":
      return abilityId(f.ability) && (f.target === null || target(f.target)) && typeof f.run === "boolean" ? { t: "setup", ability: f.ability, target: f.target, run: f.run } : null;
    case "worktree-remove":
      return id(f.id) ? { t: "worktree-remove", id: f.id } : null;
    case "check":
      if (!id(f.id) || typeof f.script !== "string" || f.script === "" || typeof f.state !== "string" || !(f.event === undefined || typeof f.event === "string")) return null;
      return { t: "check", id: f.id, script: f.script, state: f.state, ...(f.event === undefined ? {} : { event: f.event }), ...(typeof f.timezone === "string" ? { timezone: f.timezone } : {}) };
    case "attach": {
      const session = sessionRef(f.session);
      const choice = f.choice === undefined ? undefined : modelChoice(f.choice);
      if (!session || !ticket(f.ticket) || !count(f.writerEpoch) || !size(f.cols) || !size(f.rows) || choice === null) return null;
      return { t: "attach", session, ticket: f.ticket, writerEpoch: f.writerEpoch, cols: f.cols, rows: f.rows, ...(choice ? { choice } : {}), ...(f.standalone === true ? { standalone: true } : {}) };
    }
    case "screen":
      return ticket(f.ticket, "ts") ? { t: "screen", ticket: f.ticket, ...locale(f) } : null;
    case "companion": {
      const [lends, here] = [lent(f.lends), lent(f.here)];
      return lends && here ? { t: "companion", lends, here } : null;
    }
    case "companion-link": {
      const wants = lent([f.wants])?.[0];
      return wants && (f.ticket === null || ticket(f.ticket, "tc")) ? { t: "companion-link", wants, ticket: f.ticket } : null;
    }
    case "detach":
      return id(f.session) && count(f.writerEpoch) ? { t: "detach", session: f.session, writerEpoch: f.writerEpoch } : null;
    case "resend":
      return id(f.session) && count(f.writerEpoch) && (f.after === null || id(f.after)) ? { t: "resend", session: f.session, writerEpoch: f.writerEpoch, after: f.after } : null;
    default:
      return null;
  }
}

/** Parse a frame a box sent, or null. Steps are cut to TEXT_LIMIT here, once. */
export function parseBoxFrame(data: string): BoxFrame | null {
  const f = record(data);
  switch (f?.t) {
    case "hello": {
      if (!count(f.v) || !id(f.project) || !id(f.sprite) || typeof f.url !== "string") return null;
      if (!Array.isArray(f.hot) || !f.hot.every(id)) return null;
      const slugs = repos(f.repos);
      if (!slugs) return null;
      const harnesses = Array.isArray(f.harnesses) ? f.harnesses.filter(harnessId) : null;
      return {
        t: "hello",
        v: f.v,
        project: f.project,
        sprite: f.sprite,
        url: f.url,
        hot: f.hot as string[],
        repos: slugs,
        ...(Array.isArray(f.caps) ? { caps: f.caps.filter((c): c is string => c === "config" || c === "terminal" || c === "info" || c === "setup" || c === "warm" || c === "steer" || c === "steer-now" || c === "choice" || c === "native-start" || c === "files" || c === "release" || c === "rest" || c === "screen" || c === "companion" || c === "check" || c === "freeze" || c === "unattended" || c === "worktrees" || c === "recall" || c === "keys") } : {}),
        ...(harnesses ? { harnesses } : {}),
        ...(count(f.rev) && f.rev ? { rev: f.rev } : {}),
        ...(f.resumed === true ? { resumed: true } : {}),
      };
    }
    case "synced":
      return count(f.rev) && typeof f.ok === "boolean" && (f.detail === null || typeof f.detail === "string")
        ? { t: "synced", rev: f.rev, ok: f.ok, detail: f.detail?.slice(0, 600) ?? null } : null;
    case "accepted":
      return count(f.seq) && id(f.turn) ? { t: "accepted", seq: f.seq, turn: f.turn } : null;
    case "steered":
      return count(f.seq) && id(f.turn) && id(f.target) && f.target !== f.turn && id(f.session) && finite(f.at)
        ? { t: "steered", seq: f.seq, turn: f.turn, target: f.target, session: f.session, at: f.at } : null;
    case "reseed":
      return id(f.turn) ? { t: "reseed", turn: f.turn } : null;
    case "file":
      return id(f.id) && typeof f.error === "string" ? { t: "file", id: f.id, error: cut(f.error, TEXT_LIMIT) } : null;
    case "checked": {
      if (!id(f.id) || typeof f.output !== "string") return null;
      const answer = { t: "checked" as const, id: f.id, output: cut(f.output, CHECK_OUTPUT_LIMIT) };
      if (typeof f.error === "string" && f.error !== "") return { ...answer, error: cut(f.error, CHECK_ERROR_LIMIT) };
      return f.error === undefined && typeof f.state === "string" && f.state.length <= CHECK_STATE_LIMIT ? { ...answer, state: f.state } : null;
    }
    case "forgotten":
      return Array.isArray(f.turns) && f.turns.length <= OPEN_TURNS_LIMIT && f.turns.every(id) ? { t: "forgotten", turns: f.turns as TurnId[] } : null;
    case "switched":
      if (!id(f.session) || !count(f.writerEpoch) || typeof f.model !== "string" || f.model.trim() === "" || f.model.length > MODEL_TEXT_LIMIT) return null;
      return { t: "switched", session: f.session, writerEpoch: f.writerEpoch, model: f.model };
    case "view":
      if (!id(f.session) || !count(f.writerEpoch) || (f.view !== "chat" && f.view !== "terminal") || !(f.reason === null || typeof f.reason === "string")) return null;
      return { t: "view", session: f.session, writerEpoch: f.writerEpoch, view: f.view, reason: f.reason === null ? null : cut(f.reason, TEXT_LIMIT) };
    case "backfill": {
      if (!count(f.seq) || !id(f.session) || !harnessId(f.harness) || !count(f.writerEpoch) || typeof f.more !== "boolean") return null;
      if (!(f.after === null || id(f.after)) || !(f.cursor === null || id(f.cursor)) || !Array.isArray(f.messages) || f.messages.length > BACKFILL_PAGE) return null;
      const messages: BackfillMessage[] = [];
      for (const item of f.messages) {
        const m = object(item);
        if (!m || !id(m.id) || (m.role !== "owner" && m.role !== "bot") || typeof m.text !== "string" || !finite(m.at)) return null;
        messages.push({ id: m.id, role: m.role, text: m.text, at: m.at });
      }
      return { t: "backfill", seq: f.seq, session: f.session, harness: f.harness, writerEpoch: f.writerEpoch, after: f.after, cursor: f.cursor, more: f.more, messages };
    }
    case "started":
      return count(f.seq) && id(f.turn) && id(f.session) && finite(f.at)
        ? { t: "started", seq: f.seq, turn: f.turn, session: f.session, at: f.at, ...(f.own === true ? { own: true as const } : {}) }
        : null;
    case "progress": {
      if (!id(f.turn) || !Array.isArray(f.steps)) return null;
      const steps = f.steps.slice(-STEPS_LIMIT).map(step);
      return steps.every((s) => s !== null) ? { t: "progress", turn: f.turn, steps: steps as Step[] } : null;
    }
    case "delta":
      return id(f.turn) && typeof f.text === "string" ? { t: "delta", turn: f.turn, text: f.text } : null;
    case "stalled": {
      const turns = object(f.turns);
      const known = turns && Object.entries(turns).every(([turn, stall]) => id(turn) && (STALLS as readonly unknown[]).includes(stall));
      return known ? { t: "stalled", turns: turns as Record<TurnId, Stall> } : null;
    }
    case "finished": {
      const o = outcome(f.outcome);
      const u = usage(f.usage);
      if (!count(f.seq) || !id(f.turn) || !o || typeof f.reply !== "string" || u === undefined || !finite(f.at)) return null;
      const timing = boxTiming(f.timing);
      return { t: "finished", seq: f.seq, turn: f.turn, outcome: o, reply: f.reply, usage: u, at: f.at, ...(timing ? { timing } : {}) };
    }
    case "retire":
      return { t: "retire" };
    case "leaving":
      return { t: "leaving" };
    case "companion": {
      const wants = lent([f.wants])?.[0];
      return wants ? { t: "companion", wants } : null;
    }
    case "rested":
      return {
        t: "rested",
        ...(f.restartable === true ? { restartable: true } : {}),
        ...(Array.isArray(f.files) ? { files: f.files.filter((path): path is string => typeof path === "string" && path.length <= PATH_LIMIT).slice(0, FILES_WATCHED) } : {}),
      };
    case "renew":
      return typeof f.token === "string" && f.token.length <= 256 && f.token.startsWith("bks1.") ? { t: "renew", token: f.token } : null;
    case "busy":
      return Array.isArray(f.why) && f.why.length <= BUSY_REASONS.length && f.why.every((w) => (BUSY_REASONS as readonly unknown[]).includes(w)) ? { t: "busy", why: f.why as BusyReason[] } : null;
    case "commands": {
      const list = commands(f.commands);
      return list ? { t: "commands", commands: list } : null;
    }
    case "models": {
      const list = models(f.models);
      if (!list || (f.harness !== undefined && !harnessId(f.harness))) return null;
      return { t: "models", models: list, ...(f.harness === undefined ? {} : { harness: f.harness }) };
    }
    case "library":
      if (!commitId(f.commit) || typeof f.ok !== "boolean" || !(f.detail === null || typeof f.detail === "string")) return null;
      return { t: "library", commit: f.commit, ok: f.ok, detail: f.detail === null ? null : cut(f.detail, LIBRARY_DETAIL_LIMIT) };
    case "ask": {
      if (!count(f.seq) || !id(f.turn) || typeof f.question !== "string" || f.question.trim() === "" || typeof f.multi !== "boolean") return null;
      if (!Array.isArray(f.options) || f.options.length > OPTIONS_LIMIT || !f.options.every((o) => typeof o === "string" && o.trim() !== "")) return null;
      if (f.share !== undefined && (!shareKind(f.share) || f.screen || f.chrome || f.options.length || f.multi)) return null;
      const options = (f.options as string[]).map((o) => cut(o, OPTION_LIMIT));
      const context = typeof f.context === "string" && f.context.trim() !== "" ? { context: cut(f.context, CONTEXT_LIMIT) } : {};
      return { t: "ask", seq: f.seq, turn: f.turn, question: cut(f.question, QUESTION_LIMIT), ...context, options, multi: f.multi, ...(f.screen === true ? { screen: true } : {}), ...(f.chrome === true ? { chrome: true } : {}), ...(f.share ? { share: f.share } : {}) };
    }
    case "notify":
      if (!count(f.seq) || !id(f.turn) || typeof f.text !== "string" || f.text.trim() === "") return null;
      return { t: "notify", seq: f.seq, turn: f.turn, text: cut(f.text, QUESTION_LIMIT) };
    case "landed":
      if (!count(f.seq) || !id(f.id) || typeof f.pr !== "string" || !PR.test(f.pr) || typeof f.text !== "string" || f.text === "") return null;
      if (f.session !== undefined && !id(f.session)) return null;
      return { t: "landed", seq: f.seq, id: f.id, pr: f.pr, text: cut(f.text, TEXT_LIMIT), ...(f.session === undefined ? {} : { session: f.session }) };
    case "worktrees": {
      const list = Array.isArray(f.list) ? f.list.slice(0, WORKTREES_LIMIT).map(worktree) : null;
      return list?.every((w) => w !== null) ? { t: "worktrees", list, ...(id(f.removal) ? { removal: f.removal } : {}) } : null;
    }
    case "setup": {
      const report = setupReport(f.report);
      return abilityId(f.ability) && report ? { t: "setup", ability: f.ability, report } : null;
    }
    case "setup-turn":
      if (!abilityId(f.ability) || !abilityId(f.step) || !(f.target === null || target(f.target))) return null;
      if (typeof f.title !== "string" || f.title.trim() === "" || typeof f.text !== "string" || f.text.trim() === "") return null;
      return { t: "setup-turn", ability: f.ability, step: f.step, target: f.target, title: cut(f.title, TAB_TITLE_LIMIT), text: cut(f.text, SETUP_TEXT_LIMIT) };
    default:
      return null;
  }
}
