// Work that took long and is done, until its owner knows. A device in front of them gets a moment to say so before any
// device is notified, because one that lost its network or fell asleep still looks as if someone were there.

/** Work done this long after the owner last asked for something is worth a push: they have likely turned to something else. */
export const LONG_WORK_MS = 60_000;
/** How long a device that says its owner is there has to answer a new reply. */
export const ANSWER_MS = 5_000;

export const UNTOLD_TABLE = `CREATE TABLE IF NOT EXISTS untold (message INTEGER PRIMARY KEY, at INTEGER NOT NULL)`;

export interface Untold {
  message: number;
  /** When the work ended. */
  at: number;
}

export class Finished {
  constructor(private readonly sql: SqlStorage) {}

  hold(message: number, now: number): void {
    this.sql.exec("INSERT OR IGNORE INTO untold (message, at) VALUES (?, ?)", message, now);
  }

  nextDue(): number | null {
    const { at } = this.sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM untold").one();
    return at === null ? null : at + ANSWER_MS;
  }

  takeDue(now: number): Untold[] {
    return this.sql.exec<{ message: number; at: number }>("DELETE FROM untold WHERE at <= ? RETURNING message, at", now - ANSWER_MS).toArray();
  }
}
