import { ATTACHMENT_MAX_BYTES, type AttachmentRef } from "./wire";

/** What an account keeps of files over the size that fits one upload. The oldest go first beyond it. */
export const LARGE_FILES_KEPT_BYTES = 20 * 1024 ** 3;
const KEPT_MS = 30 * 24 * 60 * 60_000;

/** What the Desk knows of the bots' files that R2 holds: which copy still is the file on a sleeping machine, so a link to
 * it opens without a wake, and how much the large ones take. */
export class BotFiles {
  private readonly sql: SqlStorage;
  private readonly bucket: R2Bucket | undefined;

  constructor(sql: SqlStorage, bucket: R2Bucket | undefined) {
    this.sql = sql;
    this.bucket = bucket;
  }

  /** The machine sent the file at `path`, which it can change from now on. */
  copied(bot: string, path: string, ref: AttachmentRef): void {
    this.sql.exec("INSERT OR REPLACE INTO file_copies (bot, path, ref, current) VALUES (?, ?, ?, 0)", bot, path, JSON.stringify(ref));
  }

  /** The machine sleeps, and the files at `paths` are as it sent them. */
  asleep(bot: string, paths: string[]): void {
    this.sql.exec("DELETE FROM file_copies WHERE bot = ? AND path NOT IN (SELECT value FROM json_each(?))", bot, JSON.stringify(paths));
    this.sql.exec("UPDATE file_copies SET current = 1 WHERE bot = ?", bot);
  }

  /** The machine may run, so any of its files may change. */
  awake(bot: string): void {
    this.sql.exec("UPDATE file_copies SET current = 0 WHERE bot = ? AND current = 1", bot);
  }

  async current(bot: string, path: string): Promise<AttachmentRef | null> {
    const row = this.sql.exec<{ ref: string }>("SELECT ref FROM file_copies WHERE bot = ? AND path = ? AND current = 1", bot, path).toArray()[0];
    if (!row) return null;
    const ref = JSON.parse(row.ref) as AttachmentRef;
    return (await this.bucket?.head(ref.key).catch(() => null)) ? ref : null;
  }

  async keep({ key, size }: AttachmentRef, now: number): Promise<void> {
    if (size <= ATTACHMENT_MAX_BYTES) return;
    this.sql.exec("INSERT OR REPLACE INTO large_files (key, size, at) VALUES (?, ?, ?)", key, size, now);
    const gone = this.sql.exec<{ key: string }>(
      `DELETE FROM large_files WHERE at < ? OR key IN (
         SELECT key FROM (SELECT key, SUM(size) OVER (ORDER BY at DESC, rowid DESC) AS kept FROM large_files) WHERE kept > ?
       ) RETURNING key`, now - KEPT_MS, LARGE_FILES_KEPT_BYTES,
    ).toArray().map((row) => row.key);
    if (gone.length) await this.bucket?.delete(gone);
  }
}
