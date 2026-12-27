import { LARGE_UPLOADS } from "./clientwire";
import type { FileGrant } from "./wire";

/** A box from before large files had no time limit stops the turn at a grant's deadline: no file is kept this long. */
const DEADLINE_MS = LARGE_UPLOADS.days * 24 * 60 * 60_000;

/** Which of the owner's large files each turn may read, for as long as it runs. */
export class FileGrants {
  constructor(private readonly sql: SqlStorage) {}

  grant(turn: string, bot: string, key: string, now: number): FileGrant {
    this.sql.exec("DELETE FROM file_grants WHERE NOT EXISTS (SELECT 1 FROM turns t WHERE t.id = file_grants.turn AND t.state != 'finished')");
    const { token } = this.sql.exec<{ token: string }>(
      `INSERT INTO file_grants (turn, bot, token, files) VALUES (?1, ?2, ?3, json_array(?4))
       ON CONFLICT (turn) DO UPDATE SET files = iif(EXISTS (SELECT 1 FROM json_each(files) WHERE value = ?4), files, json_insert(files, '$[#]', ?4))
       RETURNING token`, turn, bot, crypto.randomUUID(), key,
    ).one();
    return { token, deadline: now + DEADLINE_MS };
  }

  permits(token: string | null, bot: string, key: string): boolean {
    return !!token && this.sql.exec(
      `SELECT 1 FROM file_grants g JOIN turns t ON t.id = g.turn AND t.project = g.bot
       WHERE g.token = ? AND g.bot = ? AND t.stopping = 0 AND t.state NOT IN ('queued', 'finished')
       AND ? IN (SELECT value FROM json_each(g.files))`, token, bot, key,
    ).toArray().length > 0;
  }
}
