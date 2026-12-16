// The Claude Code processes on this Sprite: at most one per session, each fed one turn at a time.
// It decides nothing about the work. It starts, feeds, reads, and ends processes, and reports each turn's life to the
// Desk as durable frames through the journal.
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { DeskFrame, ModelChoice, ModelOption, Outcome, SessionId, SessionRef, TurnId } from "../../chat/src/wire.ts";
import type { OwnerChannel } from "./owner.ts";
import type { MachineAuth } from "./machineauth.ts";
import {
  AuthError,
  type Emit,
  FRESH_READING,
  INITIALIZE_LINE,
  LIMIT,
  NO_CHOICE,
  type Reading,
  choiceLines,
  inTerminal,
  limitResetsAt,
  parseLine,
  spawnSpec,
  translate,
  userLine,
} from "./claude.ts";
import type { UserBlock } from "./attachments.ts";
import { Background } from "./background.ts";
import type { BoxConfig } from "./config.ts";
import type { Journal } from "./journal.ts";

/** Where frames go: the link numbers durable ones and journals them before it sends whatever it can. A turn is finished
 * in the journal by its `finished` frame alone. */
export interface Outbound {
  emit(frame: Emit): void;
  /** A process said which slash commands and skills it offers. */
  commands?(commands: string[], skills: string[]): void;
  /** A process said which models it offers. */
  models?(models: ModelOption[]): void;
}

/** A turn from the Desk, with its attachments already turned into content blocks when it had any. */
export type TurnFrame = Extract<DeskFrame, { t: "turn" }> & { content?: UserBlock[] };

/** One session's live process. `inflight` is the turn its stdin last got; the next `result` on stdout belongs to it. */
export interface Hot {
  session: SessionId;
  child: ChildProcess;
  inflight: TurnId | null;
  /** Turns that arrived while one was in flight, injected in order as each finishes. */
  waiting: TurnFrame[];
  reading: Reading;
  /** The model and effort the process runs with now. */
  choice: ModelChoice;
  lastActivity: number;
  /** Started with --session-id and not yet given a turn: the journal learns of the session at its first turn, so a
   * warmed process that dies unused is started fresh again rather than resumed from a transcript that never existed. */
  unrecorded: boolean;
  /** Its background tasks, from Claude Code's own reports. */
  background: Background;
  /** Claude Code said it started (its first system init): every later init with no turn in flight opens one it started
   * itself. */
  initialized: boolean;
  /** Why the box is ending it, so its exit is not mistaken for a crash. */
  ending: "stop" | "reap" | "shutdown" | null;
  /** Started before the skills or the global AGENTS.md changed, which Claude Code reads only at start: it ends once idle. */
  stale: boolean;
  /** The last lines of output that were not stream-json, and stderr: where Claude Code says why it refused. */
  tail: string;
}

export const END_GRACE_MS = 10_000;
/** At most this many Claude Code processes live at once: a bot's tabs each keep one, and each takes about 250 MB. */
export const HOT_LIMIT = 6;
const TAIL_LIMIT = 4000;

export class Supervisor {
  private readonly hot = new Map<SessionId, Hot>();

  private readonly config: BoxConfig;
  private readonly journal: Journal;
  private readonly out: Outbound;
  private readonly spawner: typeof spawn;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  private quietSince: number;
  private owner: OwnerChannel | null = null;
  private machine: () => MachineAuth | null = () => null;
  private modelsKnown = false;

  constructor(
    config: BoxConfig,
    journal: Journal,
    out: Outbound,
    spawner: typeof spawn = spawn,
    now: () => number = Date.now,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.config = config;
    this.journal = journal;
    this.out = out;
    this.spawner = spawner;
    this.now = now;
    this.env = env;
    this.quietSince = now();
  }

  /** At startup, before the link opens: every turn the journal accepted and never finished was cut off with the old
   * daemon (its processes died with it). Each is reported `finished: interrupted`; none is run again, because a turn
   * may have pushed, paid, or written before it died. The owner decides. */
  recover(): void {
    for (const { turn } of this.journal.unfinished()) this.finish(turn, { kind: "interrupted" }, "");
  }

  /** A turn from the Desk.
   *   journal knows the turn -> nothing: it runs here, or its `finished` is in the unacked frames or already acked
   *   session not fresh and not in the journal -> finished { error: "session <id> is not on this Sprite" }
   *   hot process idle      -> inject; busy -> wait behind its turn
   *   no process            -> spawn (resume iff journal.hasSession), inject
   * A session open in another process here (the owner's terminal) makes Claude Code refuse it: the turn finishes
   * `in-terminal` and the owner reads that in the bot's chat. */
  turn(frame: TurnFrame): void {
    if (this.journal.turn(frame.turn) !== null) return;
    const hot = this.hot.get(frame.session.id);
    if (hot) {
      if (hot.waiting.some((w) => w.turn === frame.turn)) return;
      if (hot.inflight === null && hot.ending === null) this.inject(hot, frame);
      else hot.waiting.push(frame);
      return;
    }
    const resume = this.journal.hasSession(frame.session.id);
    if (!frame.session.fresh && !resume) {
      this.journal.record({ k: "accepted", turn: frame.turn, session: frame.session.id, at: this.now() });
      this.out.emit({ t: "accepted", turn: frame.turn });
      this.finish(frame.turn, { kind: "error", message: `Session ${frame.session.id} is not on this Sprite.` }, "");
      return;
    }
    let started: Hot;
    try {
      started = this.start(frame.session, resume, frame.choice);
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
      this.journal.record({ k: "accepted", turn: frame.turn, session: frame.session.id, at: this.now() });
      this.out.emit({ t: "accepted", turn: frame.turn });
      this.finish(frame.turn, { kind: "error", message: error.message }, "");
      return;
    }
    this.inject(started, frame);
  }

  /** The doorbell's hint: start the session's process now, with no turn, so the turn that follows over the link is
   * injected into a live process. Ignored when the session is hot, or a resumed session this Sprite never ran. */
  warm(session: SessionRef): void {
    if (this.hot.has(session.id)) return;
    const resume = this.journal.hasSession(session.id);
    if (!session.fresh && !resume) return;
    try {
      this.start(session, resume);
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
    }
  }

  /** The owner's Stop: SIGTERM the session's process group, SIGKILL after END_GRACE_MS (the runner's _end). Its
   * in-flight turn finishes as `stopped`; the transcript stays for the next resume. */
  stop(session: SessionId): void {
    const hot = this.hot.get(session);
    if (!hot || hot.ending !== null) return;
    hot.ending = "stop";
    this.end(hot, "SIGTERM");
  }

  /** The box's `chat` MCP server, offered to every process started from now on. */
  offer(owner: OwnerChannel): void {
    this.owner = owner;
  }

  /** Where every process started from now on gets the gateway's placeholders, when the box runs on the gateway. */
  useMachineAuth(source: () => MachineAuth | null): void {
    this.machine = source;
  }

  /** The turn `session`'s process is on, or null. */
  inflight(session: SessionId): TurnId | null {
    return this.hot.get(session)?.inflight ?? null;
  }

  /** Sessions with a live process, for hello. */
  sessions(): SessionId[] {
    return [...this.hot.keys()];
  }

  /** Whether the Sprite must stay awake: a turn is in flight, the Desk's or one Claude Code started itself, or a background
   * task still makes progress. */
  busy(): boolean {
    const stuckMs = this.config.hold.stuckS * 1000;
    return [...this.hot.values()].some((h) => h.inflight !== null || h.waiting.length > 0 || h.background.holds(h.child.pid, stuckMs));
  }

  /** The newest activity on any process (a line read, a turn injected), or when the last process ended, for the hold
   * policy. */
  lastActivity(): number {
    return Math.max(this.quietSince, ...[...this.hot.values()].map((h) => h.lastActivity));
  }

  /** End processes idle for `hold.processGraceS`: close stdin, which ends a stream-json session cleanly; process-group
   * kill after END_GRACE_MS if it lingers. */
  reap(): void {
    const now = this.now();
    for (const hot of this.hot.values()) {
      if (hot.ending !== null || hot.inflight !== null || hot.waiting.length > 0 || hot.background.working()) continue;
      if (now - hot.lastActivity < this.config.hold.processGraceS * 1000) continue;
      this.retire(hot);
    }
  }

  /** The library changed on disk: end every idle process now and each busy one once its turns are done, so each session
   * resumes on a process that reads the new skills and AGENTS.md. */
  refresh(): void {
    for (const hot of this.hot.values()) {
      if (hot.ending !== null) continue;
      if (hot.inflight === null && hot.waiting.length === 0) this.retire(hot);
      else hot.stale = true;
    }
  }

  /** Before a process starts at HOT_LIMIT, end the least recently active idle one; its session resumes on its next
   * turn. A busy process is never ended for this, so the limit may be passed while every process works. */
  private makeRoom(): void {
    const live = [...this.hot.values()].filter((h) => h.ending === null);
    if (live.length < HOT_LIMIT) return;
    const idle = live.filter((h) => h.inflight === null && h.waiting.length === 0).sort((a, b) => a.lastActivity - b.lastActivity)[0];
    if (idle) this.retire(idle);
  }

  /** Close stdin, which ends a stream-json session cleanly; process-group kill after END_GRACE_MS if it lingers. */
  private retire(hot: Hot): void {
    hot.ending = "reap";
    hot.child.stdin?.end();
    this.killLater(hot);
  }

  /** End every process (daemon shutdown). In-flight turns finish as interrupted. */
  async shutdown(): Promise<void> {
    const exits = [...this.hot.values()].map((hot) => {
      const exited = new Promise<void>((resolve) => hot.child.once("close", () => resolve()));
      if (hot.inflight !== null) this.finish(hot.inflight, { kind: "interrupted" }, "");
      hot.inflight = null;
      hot.waiting = [];
      hot.ending = "shutdown";
      this.end(hot, "SIGTERM");
      return hot.child.exitCode === null && hot.child.signalCode === null ? exited : Promise.resolve();
    });
    await Promise.all(exits);
  }

  /** journal.record accepted -> out.emit({ t: "accepted", turn }) -> write userLine(text) to stdin; inflight = turn. */
  private inject(hot: Hot, frame: TurnFrame): void {
    const now = this.now();
    if (hot.unrecorded) {
      this.journal.record({ k: "session", session: hot.session, at: now });
      hot.unrecorded = false;
    }
    this.journal.record({ k: "accepted", turn: frame.turn, session: hot.session, at: now });
    this.out.emit({ t: "accepted", turn: frame.turn });
    hot.inflight = frame.turn;
    hot.reading = { ...hot.reading, turn: frame.turn, started: false };
    hot.lastActivity = now;
    const choice = frame.choice ?? hot.choice;
    hot.child.stdin?.write(choiceLines(hot.choice, choice) + userLine(frame.content ?? frame.text));
    hot.choice = choice;
  }

  /** A turn Claude Code started itself, when a background task it ran ended: the Desk makes it from its started frame,
   * and it runs as any turn does, holding the Sprite awake and the Desk's next turn back until its result. */
  private own(hot: Hot): void {
    const turn = `own:${randomUUID()}`;
    const now = this.now();
    if (hot.unrecorded) {
      this.journal.record({ k: "session", session: hot.session, at: now });
      hot.unrecorded = false;
    }
    this.journal.record({ k: "accepted", turn, session: hot.session, at: now });
    this.out.emit({ t: "started", turn, session: hot.session, at: now, own: true });
    hot.inflight = turn;
    hot.reading = { ...hot.reading, turn, started: true };
  }

  /** Spawn per spawnSpec in its own process group (`detached: true`, never unref'd: the runner's start_new_session),
   * read stdout line by line through parseLine and translate, and on exit finish an in-flight turn. */
  private start(session: SessionRef, resume: boolean, choice: ModelChoice = NO_CHOICE): Hot {
    this.makeRoom();
    const spec = spawnSpec(this.config, session, resume, this.env, this.owner, choice, this.machine());
    const child = this.spawner(spec.argv[0]!, spec.argv.slice(1), { cwd: spec.cwd, env: spec.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const hot: Hot = {
      session: session.id,
      child,
      inflight: null,
      waiting: [],
      reading: FRESH_READING,
      choice,
      lastActivity: this.now(),
      unrecorded: !resume,
      background: new Background(this.now),
      initialized: false,
      ending: null,
      stale: false,
      tail: "",
    };
    this.hot.set(session.id, hot);
    const keep = (text: string) => {
      hot.tail = (hot.tail + text).slice(-TAIL_LIMIT);
    };
    child.stdin?.on("error", () => {});
    if (!this.modelsKnown && this.out.models) child.stdin?.write(INITIALIZE_LINE);
    child.stderr?.setEncoding("utf8").on("data", keep);
    createInterface({ input: child.stdout! }).on("line", (line) => {
      hot.lastActivity = this.now();
      const message = parseLine(line);
      hot.background.see(message);
      if (!message) {
        if (line.trim() !== "") keep(line + "\n");
        return;
      }
      if (message.type === "models" && !this.modelsKnown) {
        this.modelsKnown = true;
        this.out.models?.(message.models);
      }
      if (message.type === "models" || message.type === "control") return;
      if (hot.inflight === null && hot.ending === null && ((message.type === "system" && hot.initialized) || (message.type === "assistant" && !message.subagent))) this.own(hot);
      if (message.type === "system") hot.initialized = true;
      if (message.type === "system" && !hot.stale) this.out.commands?.(message.commands, message.skills);
      const { emits, reading } = translate(message, hot.reading, hot.session, this.now());
      hot.reading = reading;
      for (const emit of emits) {
        if (emit.t === "finished") this.settle(hot, emit);
        else this.out.emit(emit);
      }
    });
    let closed = false;
    const close = (code: number | null, signal: NodeJS.Signals | null) => {
      if (closed) return;
      closed = true;
      this.onExit(hot, code, signal, hot.tail);
    };
    // A spawn that failed (no such binary) may never emit close.
    child.on("error", (error) => {
      keep(`${error.message}\n`);
      if (child.pid === undefined) close(null, null);
    });
    // close, not exit: it comes after stdout ended, so a last result line is read before the turn is judged cut off.
    child.on("close", close);
    return hot;
  }

  /** A turn's result: send it (its durable frame is the journal's record of the finish), and give the process the next
   * waiting turn. */
  private settle(hot: Hot, finished: Extract<Emit, { t: "finished" }>): void {
    this.out.emit(finished);
    hot.inflight = null;
    const next = hot.waiting.shift();
    if (next && hot.ending === null) this.inject(hot, next);
    else if (!next && hot.stale && hot.ending === null) this.retire(hot);
  }

  private onExit(hot: Hot, code: number | null, signal: NodeJS.Signals | null, tail: string): void {
    if (this.hot.get(hot.session) === hot) this.hot.delete(hot.session);
    this.quietSince = this.now();
    if (hot.inflight !== null) this.finish(hot.inflight, exitOutcome(hot, code, signal, tail, this.now()), "");
    hot.inflight = null;
    const waiting = hot.waiting;
    hot.waiting = [];
    for (const frame of waiting) this.turn(frame);
  }

  private finish(turn: TurnId, outcome: Outcome, reply: string): void {
    this.out.emit({ t: "finished", turn, outcome, reply, usage: null, at: this.now() });
  }

  private end(hot: Hot, signal: NodeJS.Signals): void {
    signalGroup(hot.child, signal);
    this.killLater(hot);
  }

  private killLater(hot: Hot): void {
    const timer = setTimeout(() => signalGroup(hot.child, "SIGKILL"), END_GRACE_MS);
    hot.child.once("exit", () => clearTimeout(timer));
  }
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

/** Why a process that ended with a turn in flight ended it. A process that never echoed the turn back refused it, so
 * nothing ran and Claude Code's own words are the error; one that started it and died may have had effects. */
export function exitOutcome(hot: Pick<Hot, "ending" | "reading">, code: number | null, signal: NodeJS.Signals | null, tail: string, now: number): Outcome {
  if (hot.ending === "stop") return { kind: "stopped" };
  if (inTerminal(tail)) return { kind: "in-terminal" };
  if (LIMIT.test(tail)) return { kind: "limited", until: limitResetsAt(tail, now) };
  if (!hot.reading.started) {
    const words = tail.trim().split("\n").slice(-3).join("\n");
    return { kind: "error", message: words || `Claude Code exited (${signal ?? `code ${code}`}) before it took the turn.` };
  }
  return { kind: "interrupted" };
}
