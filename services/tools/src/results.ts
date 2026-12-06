import { INLINE_LIMIT, PREVIEW_CHARS, type ResultStore, type StoredRef } from "./connectors";

/** Rows stay well under SQLite's 2 MB row limit even at 3 UTF-8 bytes per UTF-16 unit. */
export const CHUNK_CHARS = 500_000;
/** Stored results are read within the run that made them or soon after; a replay reads the logged slice, not this. */
export const RESULTS_TTL_MS = 7 * 24 * 3600_000;

/** Split points that never cut a surrogate pair, which SQLite TEXT would turn into replacement characters. */
export function chunkBounds(text: string, size: number): Array<[number, number]> {
  const bounds: Array<[number, number]> = [];
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + size, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    bounds.push([start, end]);
    start = end;
  }
  return bounds;
}

export function sqlResults(sql: SqlStorage, now: () => number): ResultStore {
  sql.exec(`CREATE TABLE IF NOT EXISTS result_refs (ref TEXT PRIMARY KEY, chars INTEGER NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS result_chunks (ref TEXT NOT NULL, start INTEGER NOT NULL, stop INTEGER NOT NULL, chunk TEXT NOT NULL,
      PRIMARY KEY (ref, start))`);
  return {
    put(text: string): StoredRef {
      const at = now();
      sql.exec("DELETE FROM result_chunks WHERE ref IN (SELECT ref FROM result_refs WHERE created_at < ?)", at - RESULTS_TTL_MS);
      sql.exec("DELETE FROM result_refs WHERE created_at < ?", at - RESULTS_TTL_MS);
      const ref = `r_${crypto.randomUUID()}`;
      sql.exec("INSERT INTO result_refs (ref, chars, created_at) VALUES (?, ?, ?)", ref, text.length, at);
      for (const [start, end] of chunkBounds(text, CHUNK_CHARS)) {
        sql.exec("INSERT INTO result_chunks (ref, start, stop, chunk) VALUES (?, ?, ?, ?)", ref, start, end, text.slice(start, end));
      }
      return { ref, chars: text.length, preview: text.slice(0, PREVIEW_CHARS) };
    },
    read(ref: string, from: number, to: number): string {
      const found = sql.exec<{ chars: number }>("SELECT chars FROM result_refs WHERE ref = ?", ref).toArray()[0];
      if (!found) throw new Error(`No stored result ${ref}: it expired or never existed.`);
      const first = Math.min(Math.max(from, 0), found.chars);
      const last = Math.min(Math.max(to, first), found.chars, first + INLINE_LIMIT);
      if (last === first) return "";
      const rows = sql
        .exec<{ start: number; chunk: string }>(
          "SELECT start, chunk FROM result_chunks WHERE ref = ? AND start < ? AND stop > ? ORDER BY start",
          ref,
          last,
          first,
        )
        .toArray();
      return rows.map((r) => r.chunk.slice(Math.max(first - r.start, 0), last - r.start)).join("");
    },
  };
}
