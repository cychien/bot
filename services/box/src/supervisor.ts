// The harness processes on this Sprite: at most one per session, each fed one turn at a time.
// It decides nothing about the work. It opens, feeds, and ends sessions through their harness, and reports each turn's
// life to the Desk as durable frames through the journal.
import { spawn } from "node:child_process";
import { type DeskFrame, HARNESS_NAMES, type HarnessId, type ModelChoice, type ModelOption, type Outcome, type SessionId, type SessionRef, type TurnId } from "../../chat/src/wire.ts";
import type { OwnerChannel } from "./owner.ts";
import type { MachineAuth } from "./machineauth.ts";
import { AuthError, type Emit, NO_CHOICE } from "./claude.ts";
import type { UserBlock } from "./attachments.ts";
import type { BoxConfig } from "./config.ts";
import type { Journal } from "./journal.ts";
import type { Harness, HarnessEvent, HarnessSession } from "./harness/harness.ts";
import { harnesses } from "./harness/index.ts";

/** Where frames go: the link numbers durable ones and journals them before it sends whatever it can. A turn is finished
 * in the journal by its `finished` frame alone. */
export interface Outbound {
  emit(frame: Emit): void;
  /** A process said which slash commands and skills it offers. */
  commands?(commands: string[], skills: string[]): void;
  /** A harness said which models it offers. */
  models?(models: ModelOption[], harness: HarnessId): void;
}

/** A turn from the Desk, with its attachments already turned into content blocks when it had any. */
export type TurnFrame = Extract<DeskFrame, { t: "turn" }> & { content?: UserBlock[] };

/** One session's live process. `inflight` is the turn it runs now; turns that arrive meanwhile wait in order. */
interface Hot {
  session: SessionId;
  process: HarnessSession;
  inflight: TurnId | null;
  waiting: TurnFrame[];
  /** Started with --session-id and not yet given a turn: the journal learns of the session at its first turn, so a
   * warmed process that dies unused is started fresh again rather than resumed from a transcript that never existed. */
  unrecorded: boolean;
  /** Why the box is ending it. */
  ending: "stop" | "reap" | "shutdown" | null;
  /** Started before the skills or the global AGENTS.md changed, which a harness reads only at start: it ends once idle. */
  stale: boolean;
  gone: boolean;
}


/** At most this many harness processes live at once: a bot's tabs each keep one, and each takes about 250 MB. */
export const HOT_LIMIT = 6;

export class Supervisor {
  private readonly hot = new Map<SessionId, Hot>();

  private readonly config: BoxConfig;
  private readonly journal: Journal;
  private readonly out: Outbound;
  private readonly now: () => number;
  private readonly harnesses: ReadonlyMap<HarnessId, Harness>;
  private quietSince: number;
  private owner: OwnerChannel | null = null;
  private machine: () => MachineAuth | null = () => null;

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
    this.now = now;
    this.harnesses = harnesses(config, spawner, now, env);
    this.quietSince = now();
  }

  /** At startup, before the link opens: every turn the journal accepted and never finished was cut off with the old
   * daemon (its processes died with it). Each is reported `finished: interrupted`; none is run again, because a turn
   * may have pushed, paid, or written before it died. The owner decides. */
  recover(): void {
    for (const { turn } of this.journal.unfinished()) this.finish(turn, { kind: "interrupted" });
  }

  /** A turn from the Desk.
   *   journal knows the turn -> nothing: it runs here, or its `finished` is in the unacked frames or already acked
   *   session not fresh and not in the journal -> finished { error: "session <id> is not on this Sprite" }
   *   hot process idle      -> send; busy -> wait behind its turn
   *   no process            -> open (resume iff journal.hasSession), send
   * A session open in another process here (the owner's terminal) makes the harness refuse it: the turn finishes
   * `in-terminal` and the owner reads that in the bot's chat. */
  turn(frame: TurnFrame): void {
    if (this.journal.turn(frame.turn) !== null) return;
    const hot = this.hot.get(frame.session.id);
    if (hot) {
      if (hot.waiting.some((w) => w.turn === frame.turn)) return;
      if (hot.inflight === null && hot.ending === null) this.send(hot, frame);
      else hot.waiting.push(frame);
      return;
    }
    const resume = this.journal.hasSession(frame.session.id);
    if (!frame.session.fresh && !resume) {
      this.refuse(frame, `Session ${frame.session.id} is not on this Sprite.`);
      return;
    }
    const harness = this.journal.harnessOf(frame.session.id) ?? frame.session.harness ?? "claude";
    if (!this.harnesses.has(harness)) {
      this.refuse(frame, `This conversation runs on ${HARNESS_NAMES[harness]}, which this machine does not have.`);
      return;
    }
    let opened: Hot;
    try {
      opened = this.open(frame.session, resume, harness, frame.choice);
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
      this.refuse(frame, error.message);
      return;
    }
    this.send(opened, frame);
  }

  /** The doorbell's hint: open the session's process now, with no turn, so the turn that follows over the link goes to
   * a live process. Ignored when the session is hot, or a resumed session this Sprite never ran. */
  warm(session: SessionRef): void {
    if (this.hot.has(session.id)) return;
    const resume = this.journal.hasSession(session.id);
    if (!session.fresh && !resume) return;
    const harness = this.journal.harnessOf(session.id) ?? session.harness ?? "claude";
    if (!this.harnesses.has(harness)) return;
    try {
      this.open(session, resume, harness);
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
    }
  }

  /** The owner's Stop: its in-flight turn finishes `stopped`; the session stays for the next resume. */
  stop(session: SessionId): void {
    const hot = this.hot.get(session);
    if (!hot || hot.ending !== null) return;
    hot.ending = "stop";
    hot.process.interrupt();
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

  /** The harnesses this machine runs, for hello. */
  harnessIds(): HarnessId[] {
    return [...this.harnesses.keys()];
  }

  /** Each harness that can say its models without a conversation says them now, so a bot's model picker is not empty
   * before its first conversation on that harness. */
  async catalogs(): Promise<void> {
    for (const harness of this.harnesses.values()) {
      const catalog = await harness.catalog(this.machine()).catch(() => null);
      if (catalog) this.out.models?.(catalog.models, harness.id);
    }
  }

  /** Sessions with a live process, for hello. */
  sessions(): SessionId[] {
    return [...this.hot.keys()];
  }

  /** Whether the Sprite must stay awake: a turn is in flight, the Desk's or one the harness started itself, or a
   * background task still makes progress. */
  busy(): boolean {
    const stuckMs = this.config.hold.stuckS * 1000;
    return [...this.hot.values()].some((h) => h.inflight !== null || h.waiting.length > 0 || h.process.background(stuckMs).holds);
  }

  /** The newest activity on any process (a line read, a turn sent), or when the last process ended, for the hold
   * policy. */
  lastActivity(): number {
    return Math.max(this.quietSince, ...[...this.hot.values()].map((h) => h.process.lastActivity()));
  }

  /** End processes idle for `hold.processGraceS`. */
  reap(): void {
    const now = this.now();
    const stuckMs = this.config.hold.stuckS * 1000;
    for (const hot of this.hot.values()) {
      if (hot.ending !== null || hot.inflight !== null || hot.waiting.length > 0 || hot.process.background(stuckMs).working) continue;
      if (now - hot.process.lastActivity() < this.config.hold.processGraceS * 1000) continue;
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
    const idle = live.filter((h) => h.inflight === null && h.waiting.length === 0).sort((a, b) => a.process.lastActivity() - b.process.lastActivity())[0];
    if (idle) this.retire(idle);
  }

  private retire(hot: Hot): void {
    hot.ending = "reap";
    void hot.process.close("wait");
  }

  private refuse(frame: TurnFrame, message: string): void {
    this.journal.record({ k: "accepted", turn: frame.turn, session: frame.session.id, at: this.now() });
    this.out.emit({ t: "accepted", turn: frame.turn });
    this.finish(frame.turn, { kind: "error", message });
  }

  private record(hot: Hot, turn: TurnId, now: number): void {
    if (hot.unrecorded) {
      this.journal.record({ k: "session", session: hot.session, at: now, ...(hot.process.harness === "claude" ? {} : { harness: hot.process.harness }) });
      hot.unrecorded = false;
    }
    this.journal.record({ k: "accepted", turn, session: hot.session, at: now });
  }

  private send(hot: Hot, frame: TurnFrame): void {
    this.record(hot, frame.turn, this.now());
    this.out.emit({ t: "accepted", turn: frame.turn });
    hot.inflight = frame.turn;
    hot.process.send({ turn: frame.turn, content: frame.content ?? frame.text, choice: frame.choice ?? null });
  }

  private open(session: SessionRef, resume: boolean, harness: HarnessId, choice: ModelChoice = NO_CHOICE): Hot {
    this.makeRoom();
    const hot = { session: session.id, inflight: null, waiting: [], unrecorded: !resume, ending: null, stale: false, gone: false } as Omit<Hot, "process"> as Hot;
    const native = this.journal.native(session.id, harness);
    hot.process = this.harnesses.get(harness)!.open({ session, resume, native, choice, owner: this.owner, machine: this.machine() }, (event) => this.heard(hot, event));
    this.hot.set(session.id, hot);
    return hot;
  }

  private heard(hot: Hot, event: HarnessEvent): void {
    switch (event.t) {
      case "native":
        this.journal.record({ k: "native", session: hot.session, harness: hot.process.harness, native: event.id, at: this.now() });
        return;
      case "started":
        return this.out.emit({ t: "started", turn: event.turn, session: hot.session, at: event.at });
      case "own":
        this.record(hot, event.turn, event.at);
        this.out.emit({ t: "started", turn: event.turn, session: hot.session, at: event.at, own: true });
        hot.inflight = event.turn;
        return;
      case "progress":
      case "delta":
        return this.out.emit(event);
      case "offers":
        if (!hot.stale) this.out.commands?.(event.commands, event.skills);
        return;
      case "catalog":
        return this.out.models?.(event.catalog.models, hot.process.harness);
      case "finished":
        return this.settle(hot, event);
      case "exited":
        return this.exited(hot);
    }
  }

  /** A turn's result: send it (its durable frame is the journal's record of the finish), and give the process the next
   * waiting turn. */
  private settle(hot: Hot, finished: Extract<HarnessEvent, { t: "finished" }>): void {
    this.out.emit(finished);
    hot.inflight = null;
    if (hot.gone || hot.ending !== null) return;
    const next = hot.waiting.shift();
    if (next) this.send(hot, next);
    else if (hot.stale) this.retire(hot);
  }

  private exited(hot: Hot): void {
    hot.gone = true;
    if (this.hot.get(hot.session) === hot) this.hot.delete(hot.session);
    this.quietSince = this.now();
    hot.inflight = null;
    const waiting = hot.waiting;
    hot.waiting = [];
    for (const frame of waiting) this.turn(frame);
  }

  private finish(turn: TurnId, outcome: Outcome): void {
    this.out.emit({ t: "finished", turn, outcome, reply: "", usage: null, at: this.now() });
  }
}
