// The box's durable record, one append-only JSONL file under ~/.agents/box: which turns it accepted and finished, which
// sessions it started, and the durable frames the Desk has not acked yet. It is what makes delivery idempotent on the
// box's side: a turn the Desk sends twice is accepted once, and a frame produced while the link was down is sent when
// it comes back.
import { closeSync, existsSync, fsync, fsyncSync, ftruncateSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import type { DurableBoxFrame, HarnessId, SessionId, TurnId } from "../../chat/src/wire.ts";

interface NativeSession {
  native: string;
  at: number;
  instructionsDigest?: string;
}

export type Entry =
  /** Written before the message goes to Claude Code's stdin. */
  | { k: "accepted"; turn: TurnId; session: SessionId; at: number }
  /** Written by compaction only: live, a turn finishes with its durable `finished` frame, one write, so a crash can
   * never leave a turn finished with no frame to send. */
  | { k: "finished"; turn: TurnId; at: number }
  /** A session this box started: later turns resume it, and a fresh request for it resumes instead of failing. On the
   * harness it started on; none means Claude Code, which every session before Codex ran on. Claude Code's native
   * session is the session id itself. */
  | { k: "session"; session: SessionId; at: number; harness?: HarnessId }
  /** A harness's own session of a conversation on this machine: a Codex thread, or a Claude Code session the
   * conversation moved to after it started elsewhere. The newest per (session, harness) wins. */
  | ({ k: "native"; session: SessionId; harness: HarnessId } & NativeSession)
  | { k: "frame"; frame: DurableBoxFrame }
  | { k: "acked"; seq: number }
  | TerminalEntry;

/** A conversation the owner's terminal holds, the newest per session: `attached` while the TUI may run, `detached`
 * while its backfill pages go out (each page through `cursor` committed), `done` once the last page was. A restart
 * resumes the backfill from here. */
export interface TerminalEntry {
  k: "terminal";
  session: SessionId;
  harness: HarnessId;
  native: string | null;
  writerEpoch: number;
  ticket: string;
  /** The transcript's newest message when the terminal opened, and when that was: what was said after it is the
   * terminal's. */
  start: string | null;
  since: number;
  state: "attached" | "detached" | "done";
  cursor: string | null;
}

export const KEPT_TURNS = 1000;

interface TurnRecord {
  session: SessionId;
  state: "accepted" | "finished";
  acceptedAt: number;
  finishedAt: number | null;
}

export class Journal {
  private readonly path: string;
  private fd: number;
  private readonly turns = new Map<TurnId, TurnRecord>();
  private readonly sessions = new Map<SessionId, { at: number; harness: HarnessId }>();
  private readonly natives = new Map<SessionId, Map<HarnessId, NativeSession>>();
  private readonly frames = new Map<number, DurableBoxFrame>();
  private readonly terminals = new Map<SessionId, TerminalEntry>();
  private acked = 0;
  private highest = 0;
  private unsynced = false;
  private syncing = false;

  private constructor(path: string) {
    this.path = path;
    this.fd = openSync(path, "a");
  }

  /** Open (or create) the journal and replay it into memory. A last line with no newline is a write a crash cut off,
   * which `record` never returned from: it is truncated away, so the next record starts on a line of its own. */
  static open(path: string): Journal {
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    const whole = text.slice(0, text.lastIndexOf("\n") + 1);
    if (whole.length < text.length) truncate(path, Buffer.byteLength(whole));
    const journal = new Journal(path);
    for (const line of whole.split("\n")) {
      if (line.trim() === "") continue;
      try {
        journal.apply(JSON.parse(line) as Entry);
      } catch {
        continue;
      }
    }
    // Older boxes recorded a Codex thread during prewarm, before a session had any transcript.
    for (const [session, natives] of journal.natives) {
      if (!journal.hasSession(session)) natives.delete("codex");
    }
    return journal;
  }

  turn(turn: TurnId): "accepted" | "finished" | null {
    return this.turns.get(turn)?.state ?? null;
  }

  hasSession(session: SessionId): boolean {
    return this.sessions.has(session);
  }

  /** The harness a session started on, or null for one this box never started. */
  harnessOf(session: SessionId): HarnessId | null {
    return this.sessions.get(session)?.harness ?? null;
  }

  /** The harness's own id for a session on `harness`, or null. */
  native(session: SessionId, harness: HarnessId): string | null {
    return this.natives.get(session)?.get(harness)?.native ?? null;
  }

  instructionsDigest(session: SessionId, harness: HarnessId): string | undefined {
    return this.natives.get(session)?.get(harness)?.instructionsDigest;
  }

  /** The harnesses this machine holds a native session of `session` on. */
  nativesOf(session: SessionId): Set<HarnessId> {
    return new Set(this.natives.get(session)?.keys());
  }

  /** The terminal entry of each session that has one and is not done. */
  openTerminals(): TerminalEntry[] {
    return [...this.terminals.values()].filter((t) => t.state !== "done");
  }

  terminal(session: SessionId): TerminalEntry | null {
    return this.terminals.get(session) ?? null;
  }

  /** Append, then apply in memory. What is appended outlives this process. It outlives the machine once the disk has it
   * too, which nothing waits for: right after a wake that can take a second. What a machine that dies in it had accepted
   * comes again from the Desk, or is not known here when the Desk names it, and ends there as interrupted. */
  record(entry: Entry): void {
    writeSync(this.fd, JSON.stringify(entry) + "\n");
    this.unsynced = true;
    this.sync();
    this.apply(entry);
  }

  private sync(): void {
    if (this.syncing || !this.unsynced) return;
    this.unsynced = false;
    this.syncing = true;
    const { fd } = this;
    fsync(fd, (error) => {
      if (error && fd === this.fd) console.error("box: journal:", error);
      this.syncing = false;
      this.sync();
    });
  }

  /** The next durable frame's number: one more than the highest ever written. */
  nextSeq(): number {
    return this.highest + 1;
  }

  /** Whether durable frame `seq` has been acked. */
  ackedThrough(seq: number): boolean {
    return seq <= this.acked;
  }

  /** Durable frames after the last ack, oldest first: what goes out after every hello. */
  unacked(): DurableBoxFrame[] {
    return [...this.frames.values()].sort((a, b) => a.seq - b.seq);
  }

  /** Accepted turns with no finish: at startup they are the turns a crash or reboot cut off. */
  unfinished(): { turn: TurnId; session: SessionId }[] {
    return [...this.turns].filter(([, r]) => r.state === "accepted").map(([turn, r]) => ({ turn, session: r.session }));
  }

  /** Rewrite the file with only what is still needed: sessions, the last KEPT_TURNS turn states, the last ack, and
   * unacked frames. The highest seq is the ack or the newest unacked frame, so numbering never restarts. Written beside
   * and renamed, so a crash keeps one. */
  compact(): void {
    const kept = [...this.turns].sort(([, a], [, b]) => a.acceptedAt - b.acceptedAt).slice(-KEPT_TURNS);
    const entries: Entry[] = [
      ...[...this.sessions].map(([session, { at, harness }]): Entry => ({ k: "session", session, at, ...(harness === "claude" ? {} : { harness }) })),
      ...[...this.natives].flatMap(([session, byHarness]) =>
        [...byHarness]
          .filter(([harness, n]) => n.instructionsDigest || !(harness === "claude" && n.native === session && this.sessions.get(session)?.harness === "claude"))
          .map(([harness, n]): Entry => ({ k: "native", session, harness, ...n })),
      ),
      ...kept.flatMap(([turn, r]): Entry[] => [
        { k: "accepted", turn, session: r.session, at: r.acceptedAt },
        ...(r.finishedAt === null ? [] : [{ k: "finished", turn, at: r.finishedAt } as Entry]),
      ]),
      { k: "acked", seq: this.acked },
      ...this.openTerminals(),
      ...this.unacked().map((frame): Entry => ({ k: "frame", frame })),
    ];
    const next = `${this.path}.next`;
    const fd = openSync(next, "w");
    writeSync(fd, entries.map((e) => JSON.stringify(e) + "\n").join(""));
    fsyncSync(fd);
    closeSync(fd);
    this.close();
    renameSync(next, this.path);
    this.fd = openSync(this.path, "a");
    this.turns.clear();
    for (const [turn, r] of kept) this.turns.set(turn, r);
  }

  close(): void {
    closeSync(this.fd);
    this.fd = -1;
    this.unsynced = false;
  }

  private finished(turn: TurnId, at: number): void {
    const r = this.turns.get(turn);
    if (r) this.turns.set(turn, { ...r, state: "finished", finishedAt: at });
  }

  private setNative(session: SessionId, harness: HarnessId, native: string, at: number, instructionsDigest?: string): void {
    const byHarness = this.natives.get(session) ?? new Map<HarnessId, NativeSession>();
    byHarness.set(harness, { native, at, instructionsDigest });
    this.natives.set(session, byHarness);
  }

  private apply(entry: Entry): void {
    switch (entry.k) {
      case "accepted":
        if (!this.turns.has(entry.turn)) this.turns.set(entry.turn, { session: entry.session, state: "accepted", acceptedAt: entry.at, finishedAt: null });
        return;
      case "finished":
        this.finished(entry.turn, entry.at);
        return;
      case "session":
        if (this.sessions.has(entry.session)) return;
        this.sessions.set(entry.session, { at: entry.at, harness: entry.harness ?? "claude" });
        if ((entry.harness ?? "claude") === "claude") this.setNative(entry.session, "claude", entry.session, entry.at);
        return;
      case "native":
        this.setNative(entry.session, entry.harness, entry.native, entry.at, entry.instructionsDigest);
        return;
      case "frame":
        if (entry.frame.t === "steered") {
          const { turn, session, at } = entry.frame;
          this.turns.set(turn, { session, state: "finished", acceptedAt: at, finishedAt: at });
        }
        if (entry.frame.t === "finished") this.finished(entry.frame.turn, entry.frame.at);
        this.highest = Math.max(this.highest, entry.frame.seq);
        if (entry.frame.seq > this.acked) this.frames.set(entry.frame.seq, entry.frame);
        return;
      case "terminal":
        this.terminals.set(entry.session, entry);
        return;
      case "acked":
        this.acked = Math.max(this.acked, entry.seq);
        this.highest = Math.max(this.highest, entry.seq);
        for (const seq of this.frames.keys()) if (seq <= this.acked) this.frames.delete(seq);
        return;
    }
  }
}

function truncate(path: string, length: number): void {
  const fd = openSync(path, "r+");
  ftruncateSync(fd, length);
  fsyncSync(fd);
  closeSync(fd);
}
