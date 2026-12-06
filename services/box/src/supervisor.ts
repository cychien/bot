// The Claude Code processes on this box: at most one per session, at most `slots` at once, each fed one turn at a time.
// It decides nothing about the work. It starts, feeds, reads, and ends processes, and reports each turn's life to the
// Desk as durable frames through the journal.
import { type ChildProcess, spawn } from "node:child_process";
import type { DeskFrame, SessionId, SessionRef, TurnId } from "../../chat/src/wire.ts";
import type { Emit, Reading } from "./claude.ts";
import type { BoxConfig } from "./config.ts";
import type { Journal } from "./journal.ts";

/** Where frames go: the link numbers durable ones through the journal and sends whatever it can. */
export interface Outbound {
  emit(frame: Emit): void;
}

type TurnFrame = Extract<DeskFrame, { t: "turn" }>;

/** One session's live process. `inflight` is the turn its stdin last got; the next `result` on stdout belongs to it. */
export interface Hot {
  session: SessionId;
  child: ChildProcess;
  inflight: TurnId | null;
  reading: Reading;
  lastActivity: number;
}

export const END_GRACE_MS = 10_000;

export class Supervisor {
  private readonly hot = new Map<SessionId, Hot>();
  /** Turns waiting for a free slot. Not journaled and not accepted: the Desk still holds them as `sent` and resends
   * them on the next hello if this process dies. */
  private readonly waiting: TurnFrame[] = [];

  private readonly config: BoxConfig;
  private readonly journal: Journal;
  private readonly out: Outbound;
  private readonly spawner: typeof spawn;
  private readonly now: () => number;

  constructor(config: BoxConfig, journal: Journal, out: Outbound, spawner: typeof spawn = spawn, now: () => number = Date.now) {
    this.config = config;
    this.journal = journal;
    this.out = out;
    this.spawner = spawner;
    this.now = now;
  }

  /** At startup, before the link opens: every turn the journal accepted and never finished was cut off with the old
   * daemon (its processes died with it). Each is reported `finished: interrupted`; none is run again, because a turn
   * may have pushed, paid, or written before it died. The owner decides. */
  recover(): void {
    throw new Error("not implemented");
  }

  /** A turn from the Desk.
   *   journal says finished -> re-emit nothing (the frame is in the journal's unacked list, or the Desk already has it)
   *   journal says accepted -> nothing: it is running here
   *   workspace unknown     -> finished { error: "no workspace <name> on <box>" }
   *   session not fresh and not in the journal -> finished { error: "session <id> is not on this box" }
   *   hot process idle      -> inject
   *   no process, slot free -> spawn (resume iff journal.hasSession), journal "session" if fresh, inject
   *   no slot               -> waiting (a slot frees when a session's process ends) */
  turn(frame: TurnFrame): void {
    throw new Error("not implemented");
  }

  /** The doorbell's hint: start the session's process now, with no turn, so the turn that follows over the link is
   * injected into a live process. Ignored when the session is hot, no slot is free, or a fresh session's id is already
   * in the journal. */
  warm(session: SessionRef): void {
    throw new Error("not implemented");
  }

  /** The owner's /stop: SIGTERM the session's process group, SIGKILL after END_GRACE_MS (the runner's _end). Its
   * in-flight turn finishes as `stopped`; the transcript stays for the next resume. */
  stop(session: SessionId): void {
    throw new Error("not implemented");
  }

  /** Sessions with a live process, for hello. */
  sessions(): SessionId[] {
    return [...this.hot.keys()];
  }

  /** Whether any turn is in flight or waiting. */
  busy(): boolean {
    throw new Error("not implemented");
  }

  /** The newest activity on any process (a line read, a turn injected), for the hold policy. */
  lastActivity(): number {
    throw new Error("not implemented");
  }

  /** End idle processes whose hold ran out (Hold.always: hotS; Hold.while-busy: graceS): close stdin, which ends a
   * stream-json session cleanly; process-group kill after END_GRACE_MS if it lingers. Then start waiting turns. */
  reap(): void {
    throw new Error("not implemented");
  }

  /** End every process (daemon shutdown). In-flight turns finish as interrupted. */
  async shutdown(): Promise<void> {
    throw new Error("not implemented");
  }

  /** journal.record accepted -> out.emit({ t: "accepted", turn }) -> write userLine(text) to stdin; inflight = turn. */
  private inject(hot: Hot, frame: TurnFrame): void {
    throw new Error("not implemented");
  }

  /** Spawn per spawnSpec in its own process group (`detached: true`, never unref'd: the runner's start_new_session),
   * read stdout line by line through parseLine and translate, and on exit finish an in-flight turn as interrupted, or
   * limited when the last output matched LIMIT. */
  private start(frame: TurnFrame, resume: boolean): Hot {
    throw new Error("not implemented");
  }

  private onExit(hot: Hot, code: number | null, signal: NodeJS.Signals | null, tail: string): void {
    throw new Error("not implemented");
  }
}
