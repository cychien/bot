// The box's durable record, one append-only JSONL file under ~/.agents/box: which turns it accepted and finished, which
// sessions it started, and the durable frames the Desk has not acked yet. It is what makes delivery idempotent on the
// box's side: a turn the Desk sends twice is accepted once, and a frame produced while the link was down is sent when
// it comes back.
import type { DurableBoxFrame, SessionId, TurnId } from "../../chat/src/wire.ts";

export type Entry =
  /** Written before the message goes to Claude Code's stdin. */
  | { k: "accepted"; turn: TurnId; session: SessionId; at: number }
  | { k: "finished"; turn: TurnId; at: number }
  /** A session this box started: later turns resume it, and a fresh request for it resumes instead of failing. */
  | { k: "session"; session: SessionId; at: number }
  | { k: "frame"; frame: DurableBoxFrame }
  | { k: "acked"; seq: number };

export class Journal {
  private readonly path: string;

  private constructor(path: string) {
    this.path = path;
  }

  /** Open (or create) the journal and replay it into memory. A torn last line (a crash mid-write) is ignored. */
  static open(path: string): Journal {
    throw new Error("not implemented");
  }

  turn(turn: TurnId): "accepted" | "finished" | null {
    throw new Error("not implemented");
  }

  hasSession(session: SessionId): boolean {
    throw new Error("not implemented");
  }

  /** Append and fsync, then apply in memory. */
  record(entry: Entry): void {
    throw new Error("not implemented");
  }

  /** The next durable frame's number: one more than the highest ever written. */
  nextSeq(): number {
    throw new Error("not implemented");
  }

  /** Durable frames after the last ack, oldest first: what goes out after every hello. */
  unacked(): DurableBoxFrame[] {
    throw new Error("not implemented");
  }

  /** Accepted turns with no finish: at startup they are the turns a crash or reboot cut off. */
  unfinished(): { turn: TurnId; session: SessionId }[] {
    throw new Error("not implemented");
  }

  /** Rewrite the file with only what is still needed: sessions, the last 1,000 turn states, unacked frames. */
  compact(): void {
    throw new Error("not implemented");
  }
}
