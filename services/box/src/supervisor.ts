// The harness processes on this Sprite: at most one per session, each fed one turn at a time.
// It decides nothing about the work. It opens, feeds, and ends sessions through their harness, and reports each turn's
// life to the Desk as durable frames through the journal.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { type BoxTiming, type DeskFrame, HARNESS_NAMES, type HarnessId, type Locale, type ModelChoice, type ModelOption, type Outcome, type SessionId, type SessionRef, type Stall, type TurnId, locale } from "../../chat/src/wire.ts";
import { DECIDE, type OwnerChannel } from "./owner.ts";
import type { MachineAuth } from "./machineauth.ts";
import type { ModelWatch } from "./outage.ts";
import { AuthError, type Emit, NO_CHOICE } from "./claude.ts";
import type { UserBlock } from "./attachments.ts";
import type { BoxConfig } from "./config.ts";
import type { Journal } from "./journal.ts";
import type { Harness, HarnessEvent, HarnessSession } from "./harness/harness.ts";
import { harnesses } from "./harness/index.ts";
import { withHandoff } from "./harness/handoff.ts";
import { withInformation } from "./harness/information.ts";
import { withOtherChats } from "./harness/otherChats.ts";
import { route } from "./harness/route.ts";
import { homedir } from "node:os";
import { type BotHome, botHome, sessionInstructions, withCarryOn, withCurrentSettings, withWorkspace } from "./home.ts";
import { withSkillCommand } from "./manual.ts";
import { largeOf, readAhead } from "./readahead.ts";
import { TurnReply } from "./reply.ts";
import { attachedGroups, endChildGroups } from "./processes.ts";

/** Where frames go: the link numbers durable ones and journals them before it sends whatever it can. A turn is finished
 * in the journal by its `finished` frame alone. */
export interface Outbound {
  emit(frame: Emit): void;
  /** A process said which slash commands and skills it offers. */
  commands?(commands: string[], skills: string[]): void;
  /** A harness said which models it offers. */
  models?(models: ModelOption[], harness: HarnessId): void;
  /** A turn needs the conversation seeded on its harness: the Desk sends it again with one. */
  reseed?(turn: TurnId): void;
  /** `stalls` says something else than before. */
  stalled?(): void;
  /** What a harness must know of the workspace before a turn of `session`, or null. `seeded`: it begins from the Desk's
   * log of the conversation. */
  workspace?(session: SessionId, seeded: boolean): string | null;
  /** `session` came to the end of a turn, or out of the owner's terminal. */
  settled?(session: SessionId): void;
}

/** A turn from the Desk, with its attachments already turned into content blocks when it had any. */
export type TurnFrame = Extract<DeskFrame, { t: "turn" }> & { content?: UserBlock[]; receivedAt?: number };

/** One session's live process. `inflight` is the turn it runs now; turns that arrive meanwhile wait in order. */
interface Hot {
  session: SessionId;
  ref: SessionRef;
  process: HarnessSession;
  ready: boolean;
  used: boolean;
  settings?: { digest: string; update: string; turn?: TurnId };
  timing?: BoxTiming & { receivedAt: number };
  inflight: TurnId | null;
  /** Ends what the turn in flight downloads. */
  files?: AbortController;
  /** Since when its model has not answered the turn in flight, and why, once that is worth telling. */
  silentSince: number | null;
  stall: Stall | null;
  /** What the turn in flight has told the owner so far. */
  reply: TurnReply;
  waiting: TurnFrame[];
  warmAfterExit?: SessionRef;
  /** Started with --session-id and not yet given a turn: the journal learns of the session at its first turn, so a
   * warmed process that dies unused is started fresh again rather than resumed from a transcript that never existed. */
  unrecorded: boolean;
  /** Why the box is ending it. `switch`: the conversation moves to another harness, whose process opens once this one
   * is gone. */
  ending: "stop" | "reap" | "shutdown" | "switch" | "memory" | null;
  /** How long the machine slept since the process was last active. */
  slept?: { since: number; ms: number };
  /** Started before the skills or the global AGENTS.md changed, which a harness reads only at start: it ends once idle. */
  stale: boolean;
  /** The owner closed its tab: it ends once idle, unless a turn or a warm comes first. */
  released: boolean;
  /** The owner left what it works on to the bot. */
  unattended: boolean;
  /** What messages offered to the turn in flight say about that, for when it reads them. */
  handovers: Map<TurnId, boolean>;
  /** How often the turn in flight ran into a question of the harness's own that the bot decides, and whether one is open. */
  decisions: number;
  undecided: boolean;
  gone: boolean;
}


/** At most this many harness processes live at once: a bot's tabs each keep one, and each takes about 250 MB. */
export const HOT_LIMIT = 6;
/** Conversations whose process outlasts the idle seconds before a sleep. Each one more makes every wake slower: a
 * machine takes a second or two longer to resume for each GB its processes hold. */
const RESTING = 2;
/** A harness that was to have a message read now has done it by then. */
const READ_NOW_MS = 8_000;
/** A model that is back sooner was never missed. */
const BLIP_MS = 1_500;
/** Its machine costs money while it waits, so after this long the harness hears of the outage and ends the turn. */
const LONGEST_OUTAGE_MS = 15 * 60_000;
const MODEL_AWAY = "The model could not be reached for too long. Send a message to go on.";
const SURPLUS_IDLE_MS = 5_000;
/** A harness that keeps asking after this many reaches the owner after all. */
const MOST_DECISIONS = 3;

export class Supervisor implements ModelWatch {
  private readonly hot = new Map<SessionId, Hot>();
  /** Messages that a turn was cut for, until they run. */
  private readonly cutFor = new Set<TurnId>();
  private conserving = false;
  /** Sessions the owner's terminal holds: nothing here opens a process for them until released. */
  private readonly held = new Set<SessionId>();

  private readonly config: BoxConfig;
  private readonly journal: Journal;
  private readonly out: Outbound;
  private readonly now: () => number;
  private readonly harnesses: Map<HarnessId, Harness>;
  private readonly env: NodeJS.ProcessEnv;
  private readonly ahead: (harness: Harness, runs: boolean) => void;
  private quietSince: number;
  private owner: OwnerChannel | null = null;
  private machine: (session?: SessionId) => MachineAuth | null = () => null;
  private readonly home: BotHome;

  constructor(
    config: BoxConfig,
    journal: Journal,
    out: Outbound,
    spawner: typeof spawn = spawn,
    now: () => number = Date.now,
    env: NodeJS.ProcessEnv = process.env,
    ahead: (harness: Harness, runs: boolean) => void = (harness, runs) => void readAhead(harness.reads(), runs),
  ) {
    this.ahead = ahead;
    this.config = config;
    this.env = env;
    this.journal = journal;
    this.out = out;
    this.now = now;
    this.harnesses = harnesses(config, spawner, now, env);
    this.home = botHome(env.HOME ?? homedir());
    this.quietSince = now();
  }

  /** At startup, before the link opens: every turn the journal accepted and never finished was cut off with the old
   * daemon (its processes died with it). Each is reported `finished: interrupted`; none is run again, because a turn
   * may have pushed, paid, or written before it died. The owner decides. */
  recover(): void {
    for (const { turn } of this.journal.unfinished()) this.finish(turn, { kind: "interrupted" });
  }

  canSteer(session: SessionId, target: TurnId): boolean {
    const hot = this.hot.get(session);
    return !!hot && hot.inflight === target && !hot.ending && !!hot.process.steer;
  }

  steer(frame: Extract<DeskFrame, { t: "steer" }>, content: string | UserBlock[]): void {
    const hot = this.hot.get(frame.session);
    if (!hot?.process.steer || !this.canSteer(frame.session, frame.target) || this.journal.turn(frame.turn)) return;
    if (frame.unattended !== undefined) hot.handovers.set(frame.turn, frame.unattended);
    hot.process.steer({ turn: frame.turn, content: withSkillCommand(content, this.home, hot.process.harness), choice: frame.choice });
  }

  /** The owner does not wait for the running turn to read `turns`. One that cannot read them now is stopped, so that they
   * run next. */
  steerNow({ session, target, turns }: Extract<DeskFrame, { t: "steer-now" }>): void {
    const hot = this.hot.get(session);
    const unread = () => (hot?.inflight === target && hot.ending === null ? turns.filter((turn) => !this.journal.turn(turn)) : []);
    if (!hot || !unread().length) return;
    const cutForThem = () => {
      for (const turn of unread()) this.cutFor.add(turn);
      this.cut(hot);
    };
    if (!hot.process.steerNow?.(unread())) return cutForThem();
    setTimeout(() => {
      if (unread().length) cutForThem();
    }, READ_NOW_MS).unref();
  }

  /** The owner picked another model or effort: work under way goes on with it, and so does what waits behind that. */
  choose(session: SessionId, choice: ModelChoice): void {
    const hot = this.hot.get(session);
    if (!hot) return;
    hot.waiting = hot.waiting.map((frame) => ({ ...frame, choice }));
    if (hot.inflight !== null && hot.ending === null) hot.process.choose?.(choice);
  }

  /** A turn from the Desk, on the harness it names (none: Claude Code).
   *   journal knows the turn             -> nothing: it runs here, or its `finished` is in the unacked frames or acked
   *   the session's process is busy      -> wait behind its turn
   *   otherwise                          -> route.ts: send, open, switch (close the other harness's process, then
   *                                         open), or ask the Desk for a seed
   * A session open in another process here (the owner's terminal) makes the harness refuse it: the turn finishes
   * `in-terminal` and the owner reads that in the bot's chat. */
  turn(frame: TurnFrame): void {
    if (this.journal.turn(frame.turn) !== null) return;
    if (this.held.has(frame.session.id)) return this.refuse(frame, "", { kind: "in-terminal" });
    const hot = this.hot.get(frame.session.id);
    if (hot) hot.released = false;
    if (hot?.waiting.some((w) => w.turn === frame.turn)) return;
    if (hot && (hot.inflight !== null || hot.ending !== null || hot.waiting.length > 0)) {
      hot.waiting.push(frame);
      return;
    }
    const target = frame.session.harness ?? "claude";
    if (!this.harnesses.has(target)) {
      this.refuse(frame, `This conversation runs on ${HARNESS_NAMES[target]}, which this machine does not have.`);
      return;
    }
    const natives = this.journal.nativesOf(frame.session.id);
    const next = route({ live: hot?.process.harness ?? null, natives }, target, frame.handoff ?? null, frame.session.fresh);
    switch (next.kind) {
      case "send":
        return this.send(hot!, frame);
      case "reseed":
        return this.out.reseed?.(frame.turn);
      case "switch":
        hot!.waiting.push(frame);
        return this.switchAway(hot!);
      case "open": {
        let opened: Hot;
        try {
          opened = this.open(frame.session, next.resume, target, frame.choice);
        } catch (error) {
          if (!(error instanceof AuthError)) throw error;
          this.refuse(frame, error.message);
          return;
        }
        this.send(opened, frame, true);
      }
    }
  }

  /** The hint that a turn for `session` comes soon (the doorbell, or the owner moving it to another harness): open its
   * process now, so the turn goes to a live one. A process on another harness is closed instead, once idle. Nothing
   * opens a harness that would start the conversation with nothing of it: that waits for the turn and its seed. */
  warm(session: SessionRef): void {
    if (this.conserving || this.held.has(session.id)) return;
    const target = session.harness ?? "claude";
    const hot = this.hot.get(session.id);
    if (hot) {
      hot.released = false;
      if (hot.inflight !== null || hot.waiting.length) return;
      if (hot.ending === "reap" || hot.ending === "switch") hot.warmAfterExit = session;
      else if (hot.process.harness !== target && hot.ending === null) {
        hot.warmAfterExit = session;
        this.switchAway(hot);
      }
      return;
    }
    const natives = this.journal.nativesOf(session.id);
    if (!this.harnesses.has(target) || !(natives.has(target) || (session.fresh && natives.size === 0))) return;
    try {
      this.open(session, natives.has(target), target);
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
    }
  }

  /** Hand `session` to the owner's terminal: one writer, so its process ends first (letting it finish cleanly), and
   * nothing opens one until `release`. Null once held; otherwise why not, in words for the owner. */
  async claim(session: SessionId): Promise<string | null> {
    const hot = this.hot.get(session);
    if (hot && (hot.inflight !== null || hot.waiting.length > 0)) return "A reply is still on its way. Open the terminal once it is done.";
    if (hot && hot.process.background(this.config.hold.stuckS * 1000).working) return "Background work of the last reply still runs. Open the terminal once it is done.";
    this.held.add(session);
    if (hot && !hot.gone) {
      if (hot.ending === null) hot.ending = "reap";
      await hot.process.close("wait");
    }
    return null;
  }

  release(session: SessionId): void {
    this.held.delete(session);
    this.out.settled?.(session);
  }

  /** The owner closed the session's tab: its process gives its memory back, now or once its work is done. */
  letGo(session: SessionId): void {
    const hot = this.hot.get(session);
    if (!hot) return;
    hot.released = true;
    if (this.idle(hot)) this.retire(hot);
  }

  /** The owner's Stop: its in-flight turn and those waiting behind it finish `stopped`. */
  stop(session: SessionId): void {
    const hot = this.hot.get(session);
    if (!hot) return;
    for (const frame of hot.waiting.splice(0)) this.refuse(frame, "", { kind: "stopped" });
    if (hot.inflight !== null && hot.ending === null) this.cut(hot);
  }

  /** Aborts once the turn ends or is stopped; undefined when it does not run. */
  whileRuns(turn: TurnId): AbortSignal | undefined {
    const hot = [...this.hot.values()].find((h) => h.inflight === turn);
    if (!hot || hot.ending) return;
    hot.files ??= new AbortController();
    return hot.files.signal;
  }

  private closeFiles(hot: Hot): void {
    hot.files?.abort();
    delete hot.files;
  }

  /** The in-flight turn finishes `stopped`, and a new process takes the session up again at once, so what the owner writes
   * next does not wait for one to start. */
  private cut(hot: Hot): void {
    hot.ending = "stop";
    this.closeFiles(hot);
    const pid = hot.process.pid;
    if (pid && process.platform === "linux") endChildGroups(pid, attachedGroups(pid));
    hot.process.interrupt();
  }

  /** The box's `chat` MCP server, offered to every process started from now on. */
  offer(owner: OwnerChannel): void {
    this.owner = owner;
  }

  /** Where every process started from now on gets the gateway's placeholders, when the box runs on the gateway. */
  useMachineAuth(source: (session?: SessionId) => MachineAuth | null): void {
    this.machine = source;
  }

  unanswered(session: SessionId, stall: Stall, since = this.now()): boolean {
    const hot = this.hot.get(session);
    if (!hot) return false;
    hot.silentSince ??= since;
    const lasted = this.now() - hot.silentSince;
    if (lasted >= BLIP_MS) this.setStall(hot, stall);
    return lasted < LONGEST_OUTAGE_MS;
  }

  answered(session: SessionId): void {
    const hot = this.hot.get(session);
    if (!hot) return;
    hot.silentSince = null;
    this.setStall(hot, null);
  }

  private setStall(hot: Hot, stall: Stall | null): void {
    if (hot.stall === stall) return;
    hot.stall = stall;
    if (hot.inflight !== null) this.out.stalled?.();
  }

  stalls(): Record<TurnId, Stall> {
    return Object.fromEntries([...this.hot.values()].flatMap(({ inflight, stall }) => (inflight !== null && stall ? [[inflight, stall]] : [])));
  }

  /** The turn `session`'s process is on, or null. */
  inflight(session: SessionId): TurnId | null {
    return this.hot.get(session)?.inflight ?? null;
  }

  /** Whether `session` is at work: on a turn, on what a turn left running, or in the owner's terminal. */
  working(session: SessionId): boolean {
    const hot = this.hot.get(session);
    return this.held.has(session) || (!!hot && this.occupied(hot));
  }

  /** Whether the owner left what `session` works on to the bot. */
  unattended(session: SessionId): boolean {
    return this.hot.get(session)?.unattended ?? false;
  }

  /** Where the owner is and what they read, as `session` was told it. */
  locale(session: SessionId): Locale {
    return locale(this.hot.get(session)?.ref ?? {});
  }

  /** The harnesses this machine runs, by id. */
  harnessMap(): ReadonlyMap<HarnessId, Harness> {
    return this.harnesses;
  }

  /** The harnesses this machine runs, for hello. */
  harnessIds(): HarnessId[] {
    return [...this.harnesses.keys()];
  }

  /** Each harness that can say its models without a conversation says them now, so a bot's model picker is not empty
   * before its first conversation on that harness. */
  async catalogs(): Promise<void> {
    await Promise.all([...this.harnesses.values()].map(async (harness) => {
      this.ahead(harness, false);
      const catalog = await harness.catalog(this.machine()).catch(() => null);
      if (catalog) this.out.models?.(catalog.models, harness.id);
    }));
  }

  canReuse(session: SessionRef): boolean {
    const hot = this.hot.get(session.id);
    return !!hot && hot.process.harness === (session.harness ?? "claude") && hot.ending === null && !hot.stale && hot.inflight === null && hot.waiting.length === 0;
  }

  drain(ids: readonly HarnessId[]): boolean {
    const affected = [...this.hot.values()].filter((h) => ids.includes(h.process.harness));
    if (affected.some((h) => !this.idle(h))) return false;
    for (const hot of affected) {
      hot.ending = "reap";
      void hot.process.close("idle");
    }
    return affected.length === 0;
  }

  replace(ids: readonly HarnessId[], paths: Record<HarnessId, string>): void {
    const next = harnesses({ ...this.config, ...paths }, spawn, this.now, this.env);
    for (const id of ids) if (!next.has(id)) throw new Error("Missing " + id);
    for (const id of ids) this.harnesses.set(id, next.get(id)!);
  }

  private idle(hot: Hot): boolean {
    return hot.inflight === null && hot.waiting.length === 0 && hot.ending === null && !hot.process.background(this.config.hold.stuckS * 1000).working;
  }

  /** Sessions with a live process, for hello. */
  sessions(): SessionId[] {
    return [...this.hot.keys()];
  }

  /** The ids the harnesses gave the conversations with a live process. */
  natives(): string[] {
    return [...this.hot.values()].flatMap((hot) => hot.process.native ?? []);
  }

  /** Whether the Sprite must stay awake: a turn is in flight, the Desk's or one the harness started itself, or a
   * background task still makes progress. */
  busy(): boolean {
    return [...this.hot.values()].some((hot) => this.occupied(hot));
  }

  private occupied(hot: Hot): boolean {
    return hot.inflight !== null || hot.waiting.length > 0 || hot.process.background(this.config.hold.stuckS * 1000).holds;
  }

  /** Whether a process still starts: a turn sent to it now waits for that. */
  starting(): boolean {
    return [...this.hot.values()].some((h) => h.ending === null && !h.ready);
  }

  pids(): number[] {
    return [...this.hot.values()].flatMap((h) => h.process.pid ?? []);
  }

  conserve(low: boolean): void {
    if (this.conserving === low) return;
    this.conserving = low;
    if (low) this.reap();
  }

  runningTurns(): Map<number, TurnId> {
    const turns = new Map<number, TurnId>();
    for (const hot of this.hot.values()) {
      if (hot.inflight && hot.process.pid && hot.ending === null) turns.set(hot.process.pid, hot.inflight);
    }
    return turns;
  }

  interruptForMemory(turn: TurnId, groups: readonly number[]): boolean {
    for (const hot of this.hot.values()) {
      if (hot.inflight !== turn || hot.ending !== null || !hot.process.pid) continue;
      hot.ending = "memory";
      endChildGroups(hot.process.pid, groups, "SIGKILL");
      void hot.process.close("memory");
      return true;
    }
    return false;
  }

  /** The files that the harnesses go through a piece at a time. */
  async reads(): Promise<string[]> {
    return (await Promise.all([...this.harnesses.values()].map((harness) => harness.reads()))).flat();
  }

  /** The large ones among them, which only a harness that starts goes through. */
  bulky(): Promise<string[]> {
    return largeOf(this.reads());
  }

  /** The newest activity on any process (a line read, a turn sent), or when the last process ended, for the hold
   * policy. */
  lastActivity(): number {
    return Math.max(this.quietSince, ...[...this.hot.values()].map((h) => h.process.lastActivity()));
  }

  /** The machine slept `ms`: its processes were kept and used nothing, so that time does not count as idle. The files
   * they work with were not kept. */
  slept(ms: number): void {
    for (const hot of this.hot.values()) hot.slept = { since: hot.process.lastActivity(), ms: ms + this.sleptOf(hot) };
    for (const id of new Set([...this.hot.values()].map((h) => h.process.harness))) this.ahead(this.harnesses.get(id)!, true);
  }

  private sleptOf(hot: Hot): number {
    return hot.slept?.since === hot.process.lastActivity() ? hot.slept.ms : 0;
  }

  /** End processes idle for `hold.processGraceS` of the machine's waking time, and within seconds all but those of the
   * conversations last spoken in and of one warmed for its first turn. One whose tab is closed ends at once. */
  reap(): void {
    const idle = [...this.hot.values()].filter((h) => this.idle(h)).sort((a, b) => b.process.lastActivity() - a.process.lastActivity());
    const open = idle.filter((h) => !h.released);
    const resting = new Set([...open.filter((h) => !h.unrecorded).slice(0, RESTING), ...open.filter((h) => h.unrecorded).slice(0, 1)]);
    for (const hot of idle) {
      const graceMs = resting.has(hot) ? this.config.hold.processGraceS * 1000 : SURPLUS_IDLE_MS;
      if (this.conserving || hot.released || this.now() - hot.process.lastActivity() - this.sleptOf(hot) >= graceMs) this.retire(hot);
    }
  }

  /** The library changed on disk: end every idle process now and each busy one once its turns are done, so each session
   * resumes on a process that reads the new skills and AGENTS.md. Where a message is likeliest next, in the conversation
   * last spoken in and in one warmed for its first turn, another starts at once. */
  refresh(): void {
    const live = [...this.hot.values()].filter((h) => h.ending === null);
    const last = Math.max(...live.filter((h) => h.used).map((h) => h.process.lastActivity()));
    for (const hot of live) {
      if (!hot.used || hot.process.lastActivity() === last) hot.warmAfterExit ??= hot.ref;
      if (this.idle(hot)) this.retire(hot);
      else hot.stale = true;
    }
  }

  /** End every process (daemon shutdown). In-flight turns finish as interrupted. */
  async shutdown(): Promise<void> {
    await Promise.all(
      [...this.hot.values()].map((hot) => {
        hot.waiting = [];
        hot.ending = "shutdown";
        return hot.process.close("now");
      }),
    );
  }

  /** Before a process starts at HOT_LIMIT, end the least recently active idle one; its session resumes on its next
   * turn. A busy process is never ended for this, so the limit may be passed while every process works. */
  private makeRoom(): void {
    const live = [...this.hot.values()].filter((h) => h.ending === null);
    if (live.length < HOT_LIMIT) return;
    const idle = live.filter((h) => this.idle(h)).sort((a, b) => a.process.lastActivity() - b.process.lastActivity())[0];
    if (idle) this.retire(idle);
  }

  private retire(hot: Hot): void {
    hot.ending = "reap";
    void hot.process.close("wait");
  }

  private refuse(frame: TurnFrame, message: string, outcome: Outcome = { kind: "error", message }): void {
    this.journal.record({ k: "accepted", turn: frame.turn, session: frame.session.id, at: this.now() });
    this.out.emit({ t: "accepted", turn: frame.turn });
    this.finish(frame.turn, outcome);
  }

  private record(hot: Hot, turn: TurnId, now: number): void {
    if (hot.unrecorded) {
      const harness = hot.process.harness;
      if (!this.journal.hasSession(hot.session)) this.journal.record({ k: "session", session: hot.session, at: now, ...(harness === "claude" ? {} : { harness }) });
      else if (harness === "claude") this.journal.record({ k: "native", session: hot.session, harness, native: hot.session, at: now });
      hot.unrecorded = false;
    }
    this.journal.record({ k: "accepted", turn, session: hot.session, at: now });
  }

  private send(hot: Hot, frame: TurnFrame, cold = false): void {
    const now = this.now();
    const receivedAt = frame.receivedAt ?? now;
    hot.timing = {
      process: cold ? "cold" : hot.used ? "reused" : "prewarmed",
      receivedAt, intakeMs: Math.max(0, now - receivedAt),
      startedMs: null, firstTextMs: null, firstToolMs: null, completeMs: 0,
    };
    hot.used = true;
    this.record(hot, frame.turn, now);
    this.out.emit({ t: "accepted", turn: frame.turn });
    this.begin(hot, frame.turn, frame.unattended === true);
    hot.silentSince = null;
    hot.stall = null;
    const message = frame.content ?? frame.text;
    const content = frame.turn.startsWith("c:") ? withSkillCommand(message, this.home, hot.process.harness) : message;
    let input = withHandoff(withInformation(content, frame.info ?? []), frame.handoff ?? null);
    if (!(typeof input === "string" && input.startsWith("/"))) {
      if (frame.others) input = withOtherChats(input, frame.others);
      const workspace = this.out.workspace?.(hot.session, frame.handoff?.kind === "seed");
      if (workspace) input = withWorkspace(input, workspace);
      if (hot.settings) {
        hot.settings.turn = frame.turn;
        if (hot.settings.update) input = withCurrentSettings(input, hot.settings.update);
      }
    }
    if (this.cutFor.delete(frame.turn)) input = withCarryOn(input);
    hot.process.send({ turn: frame.turn, content: input, choice: frame.choice ?? null });
  }

  private begin(hot: Hot, turn: TurnId, unattended: boolean): void {
    Object.assign(hot, { inflight: turn, reply: new TurnReply(), unattended, handovers: new Map(), decisions: 0, undecided: false } satisfies Partial<Hot>);
  }

  /** Close the session's process so it can move to another harness; the turns waiting on it go there once it is gone. */
  private switchAway(hot: Hot): void {
    hot.ending = "switch";
    void hot.process.close("wait");
  }

  private open(session: SessionRef, resume: boolean, harness: HarnessId, choice: ModelChoice = NO_CHOICE): Hot {
    this.makeRoom();
    const hot = { session: session.id, ref: session, ready: false, used: false, inflight: null, silentSince: null, stall: null, reply: new TurnReply(), waiting: [], unrecorded: !resume, ending: null, stale: false, released: false, unattended: false, handovers: new Map(), decisions: 0, undecided: false, gone: false } as Omit<Hot, "process"> as Hot;
    const native = this.journal.native(session.id, harness);
    // Native resumes can replay the original prompt even when the launch arguments changed.
    const instructions = this.owner && sessionInstructions(this.home);
    if (instructions) {
      const digest = createHash("sha256").update(instructions).digest("hex");
      if (digest !== this.journal.instructionsDigest(session.id, harness)) hot.settings = { digest, update: resume ? instructions : "" };
    }
    this.ahead(this.harnesses.get(harness)!, false);
    hot.process = this.harnesses.get(harness)!.open({ session, resume, native, choice, owner: this.owner, machine: this.machine(session.id) }, (event) => this.heard(hot, event));
    this.hot.set(session.id, hot);
    return hot;
  }

  private heard(hot: Hot, event: HarnessEvent): void {
    const timing = hot.timing;
    if (timing && "turn" in event && event.turn === hot.inflight) {
      if (event.t === "started") timing.startedMs ??= this.now() - timing.receivedAt;
      if (event.t === "delta" && event.text) timing.firstTextMs ??= this.now() - timing.receivedAt;
      if (event.t === "progress" && timing.firstToolMs === null && event.steps.some((s) => s.kind === "tool")) timing.firstToolMs = this.now() - timing.receivedAt;
    }
    if ("turn" in event && event.turn === hot.inflight) hot.reply.hear(event);
    switch (event.t) {
      case "ready":
        hot.ready = true;
        return;
      case "native":
        this.journal.record({ k: "native", session: hot.session, harness: hot.process.harness, native: event.id, at: this.now() });
        return;
      case "started":
        return this.out.emit({ t: "started", turn: event.turn, session: hot.session, at: event.at });
      case "steered":
        // It came as a turn too, behind one that the harness had started itself.
        hot.waiting = hot.waiting.filter((frame) => frame.turn !== event.turn);
        hot.unattended = hot.handovers.get(event.turn) ?? hot.unattended;
        return this.out.emit({ ...event, session: hot.session });
      case "own":
        this.record(hot, event.turn, event.at);
        this.out.emit({ t: "started", turn: event.turn, session: hot.session, at: event.at, own: true });
        return this.begin(hot, event.turn, hot.unattended);
      case "taken":
        this.record(hot, event.turn, event.at);
        this.out.emit({ t: "accepted", turn: event.turn });
        this.out.emit({ t: "started", turn: event.turn, session: hot.session, at: event.at });
        return this.begin(hot, event.turn, hot.handovers.get(event.turn) ?? false);
      case "ask":
        hot.undecided = hot.unattended && hot.decisions < MOST_DECISIONS;
        if (!hot.undecided) this.out.emit(event);
        return;
      case "progress":
        return this.out.emit({ t: "progress", turn: event.turn, steps: event.steps });
      case "delta":
        return this.out.emit(event);
      case "offers":
        if (!hot.stale) this.out.commands?.(event.commands, event.skills);
        return;
      case "catalog":
        return this.out.models?.(event.catalog.models, hot.process.harness);
      case "finished":
        if (!hot.undecided || event.outcome.kind !== "done" || hot.ending !== null || hot.process.closing) return this.settle(hot, event);
        hot.undecided = false;
        hot.decisions += 1;
        return hot.process.send({ turn: event.turn, content: DECIDE, choice: null });
      case "exited":
        return this.exited(hot);
    }
  }

  /** A turn's result: send it (its durable frame is the journal's record of the finish), and give the process the next
   * waiting turn. */
  private settle(hot: Hot, event: Extract<HarnessEvent, { t: "finished" }>): void {
    if (hot.settings?.turn === event.turn && event.outcome.kind === "done") {
      const harness = hot.process.harness;
      const native = this.journal.native(hot.session, harness);
      if (native) this.journal.record({ k: "native", session: hot.session, harness, native, at: event.at, instructionsDigest: hot.settings.digest });
      delete hot.settings;
    }
    let outcome = event.outcome;
    if (hot.ending === "memory" && (outcome.kind === "stopped" || outcome.kind === "interrupted")) {
      outcome = { kind: "error", reason: "memory", message: "The computer was running low on memory. Bucky interrupted this task to keep chat available. Try fewer workers, smaller batches or a computer with more memory." };
    } else if (outcome.kind === "error" && hot.stall === "unreachable") outcome = { ...outcome, message: MODEL_AWAY };
    const finished = { ...event, outcome, reply: hot.reply.whole(event.reply, outcome.kind !== "done") };
    if (hot.process.closing) hot.ending ??= "reap";
    if (hot.timing && hot.inflight === finished.turn) {
      const { receivedAt, ...timing } = hot.timing;
      timing.completeMs = this.now() - receivedAt;
      this.out.emit({ ...finished, timing });
    } else this.out.emit(finished);
    hot.timing = undefined;
    this.closeFiles(hot);
    hot.inflight = null;
    this.out.settled?.(hot.session);
    if (hot.gone || hot.ending !== null) return;
    const next = hot.waiting[0];
    if (next && ((hot.stale && !hot.process.background(this.config.hold.stuckS * 1000).working) || (next.session.harness ?? "claude") !== hot.process.harness)) this.switchAway(hot);
    else if (next) this.send(hot, hot.waiting.shift()!);
    else if ((hot.stale || hot.released) && this.idle(hot)) this.retire(hot);
  }

  private exited(hot: Hot): void {
    this.closeFiles(hot);
    hot.gone = true;
    if (this.hot.get(hot.session) === hot) this.hot.delete(hot.session);
    this.quietSince = this.now();
    hot.inflight = null;
    const waiting = hot.waiting;
    hot.waiting = [];
    for (const frame of waiting) this.turn(frame);
    if (waiting.length || hot.ending === "shutdown" || hot.released) return;
    const next = hot.warmAfterExit ?? (hot.ending === "stop" ? hot.ref : null);
    if (next) this.warm(next);
  }

  private finish(turn: TurnId, outcome: Outcome): void {
    this.out.emit({ t: "finished", turn, outcome, reply: "", usage: null, at: this.now() });
  }
}
