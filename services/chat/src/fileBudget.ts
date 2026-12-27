import { LARGE_UPLOADS } from "./clientwire";
import type { FileGrant } from "./wire";

const MINUTE = 60_000;
const PERIOD = LARGE_UPLOADS.processingDays * 24 * 60 * MINUTE;
const ALLOWANCE = LARGE_UPLOADS.processingMinutes * MINUTE;
const PER_TURN = LARGE_UPLOADS.turnMinutes * MINUTE;
export const FILE_TIMEOUT = "Processing stopped at the large file time limit. Try a shorter clip or a smaller task.";
const NO_TIME = `Large file processing time is used or reserved. The account shares ${LARGE_UPLOADS.processingMinutes} minutes over ${LARGE_UPLOADS.processingDays} days. Try again later or use files up to 25 MB.`;

type Reservation = { token: string; deadline: number; closed: number; files: string };

export class FileBudget {
  constructor(private readonly sql: SqlStorage) {}

  reserve(turn: string, bot: string, key: string, now: number): FileGrant | string {
    const existing = this.sql.exec<Reservation>("SELECT token, deadline, closed, files FROM file_time WHERE turn = ?", turn).toArray()[0];
    if (existing) {
      if (existing.closed || existing.deadline <= now) return FILE_TIMEOUT;
      const files: string[] = JSON.parse(existing.files);
      if (!files.includes(key)) this.sql.exec("UPDATE file_time SET files = json_insert(files, '$[#]', ?) WHERE turn = ?", key, turn);
      return { token: existing.token, deadline: existing.deadline };
    }

    const remaining = ALLOWANCE - this.usedAndReservedMs(now);
    if (remaining < 1_000) return NO_TIME;
    const deadline = now + Math.min(remaining, PER_TURN);
    const token = crypto.randomUUID();
    this.sql.exec("INSERT INTO file_time (turn, bot, started, deadline, token, files) VALUES (?, ?, ?, ?, ?, ?)",
      turn, bot, now, deadline, token, JSON.stringify([key]));
    return { token, deadline };
  }

  private usedAndReservedMs(now: number): number {
    const since = now - PERIOD;
    this.sql.exec("DELETE FROM file_time WHERE deadline <= ?", since);
    return this.sql.exec<{ used: number }>(
      "SELECT COALESCE(SUM(deadline - MAX(started, ?)), 0) AS used FROM file_time", since,
    ).one().used;
  }

  permits(token: string | null, bot: string, key: string, now: number): boolean {
    return !!token && this.sql.exec(
      `SELECT 1 FROM file_time f JOIN turns t ON t.id = f.turn AND t.project = f.bot
       WHERE f.token = ? AND f.bot = ? AND f.closed = 0 AND f.deadline > ?
       AND t.stopping = 0 AND t.state NOT IN ('queued', 'finished')
       AND ? IN (SELECT value FROM json_each(f.files))`, token, bot, now, key,
    ).toArray().length > 0;
  }

  finish(turn: string, now: number): boolean {
    const row = this.sql.exec<{ deadline: number }>("SELECT deadline FROM file_time WHERE turn = ?", turn).toArray()[0];
    if (!row) return false;
    this.sql.exec("UPDATE file_time SET closed = 1, files = '[]', deadline = MIN(deadline, MAX(started + 1000, ?)) WHERE turn = ?", now, turn);
    return row.deadline <= now;
  }

  nextDue(): number | null {
    return this.sql.exec<{ due: number | null }>("SELECT MIN(deadline) AS due FROM file_time WHERE closed = 0").one().due;
  }

  timedOut(turn: string): boolean {
    return this.sql.exec("SELECT 1 FROM file_time WHERE turn = ? AND closed = 1", turn).toArray().length > 0;
  }

  expired(now: number): string[] {
    return this.sql.exec<{ turn: string }>(
      "UPDATE file_time SET closed = 1, files = '[]' WHERE closed = 0 AND deadline <= ? RETURNING turn", now,
    ).toArray().map(row => row.turn);
  }
}
