import { cardLine } from "./catalog";
import { storedCard } from "./clientwire";
import { cut } from "./wire";

// Full-text search over what was said, in any language. SQLite's own tokenizers see a run of Chinese, Japanese or Korean
// as one word, so each such run is indexed as its overlapping pairs of characters, and a query is cut the same way.

const BATCH = 500;
/** How much of one message is searchable: a pasted log past this only costs room. */
const INDEXED_CHARS = 50_000;
/** The newest matching messages a query looks at. */
const MATCHES = 2_000;

const CJK = "\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Hangul}";
const RUNS = new RegExp(`[${CJK}]+|[^\\P{L}${CJK}]+|\\p{N}+`, "gu");
const IS_CJK = new RegExp(`^[${CJK}]`, "u");

function runs(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().match(RUNS) ?? [];
}

function pairs(run: string): string[] {
  const chars = [...run];
  return chars.map((char, i) => char + (chars[i + 1] ?? ""));
}

export function searchTerms(text: string): string {
  return runs(text.slice(0, INDEXED_CHARS)).flatMap((run) => IS_CJK.test(run) ? pairs(run) : [run]).join(" ");
}

/** The query as FTS5 reads it: every run must match, a word by its start; null when there is nothing to look for. */
export function searchQuery(text: string): string | null {
  const parts = runs(text).slice(0, 12).map((run) => {
    if (!IS_CJK.test(run)) return `"${run}"*`;
    const found = pairs(run);
    return found.length === 1 ? `"${found[0]}"*` : `"${found.slice(0, -1).join(" ")}"`;
  });
  return parts.length ? parts.join(" AND ") : null;
}

const scopeTerm = (bot: string) => "b" + [...new TextEncoder().encode(bot)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

export function createMessageSearch(sql: SqlStorage): void {
  sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS message_terms USING fts5(scope, terms, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0')");
  sql.exec("CREATE TABLE IF NOT EXISTS message_terms_at (one INTEGER PRIMARY KEY CHECK (one = 1), through INTEGER NOT NULL)");
  sql.exec("INSERT OR IGNORE INTO message_terms_at VALUES (1, 0)");
}

export function searchable({ text, card }: { text: string; card: string | null }): string {
  const view = card === null ? null : storedCard(JSON.parse(card));
  return view && !("note" in view) ? cardLine(view) : text;
}

/** Index one batch of the messages written since the last search; false once none is left. */
function indexBatch(sql: SqlStorage): boolean {
  const { through } = sql.exec<{ through: number }>("SELECT through FROM message_terms_at").one();
  const rows = sql.exec<{ id: number; bot: string; role: string; text: string; card: string | null }>(
    "SELECT id, bot, role, substr(text, 1, ?) AS text, card FROM chat_messages WHERE id > ? ORDER BY id LIMIT ?", INDEXED_CHARS, through, BATCH,
  ).toArray();
  for (const row of rows) {
    if (row.role !== "owner" && row.role !== "bot" && row.role !== "card") continue;
    const terms = searchTerms(searchable(row));
    if (terms) sql.exec("INSERT INTO message_terms (rowid, scope, terms) VALUES (?, ?, ?)", row.id, scopeTerm(row.bot), terms);
  }
  if (rows.length) sql.exec("UPDATE message_terms_at SET through = ?", rows.at(-1)!.id);
  return rows.length === BATCH;
}

/** Bring the index up to the newest message. It is built on search, so an account that never searches pays nothing, and
 * between batches the Desk serves whatever else came. */
export async function catchUpSearch(storage: DurableObjectStorage): Promise<void> {
  while (storage.transactionSync(() => indexBatch(storage.sql))) await scheduler.wait(0);
}

/** The newest message matching `query` in each of the bot's tabs. */
export function searchMessages(sql: SqlStorage, bot: string, query: string): Map<string, number> {
  const match = searchQuery(query);
  if (match === null) return new Map();
  const rows = sql.exec<{ tab: string; id: number }>(
    `SELECT m.tab AS tab, MAX(m.id) AS id
     FROM (SELECT rowid AS id FROM message_terms WHERE message_terms MATCH ? ORDER BY rowid DESC LIMIT ?) hit
     JOIN chat_messages m ON m.id = hit.id WHERE m.bot = ? GROUP BY m.tab`,
    `scope:${scopeTerm(bot)} AND terms:(${match})`, MATCHES, bot,
  );
  return new Map([...rows].map(({ tab, id }) => [tab, id]));
}

function parts(query: string): string[] {
  const found = runs(query).flatMap((run) => {
    const pieces = IS_CJK.test(run) ? pairs(run) : [run];
    return pieces.length > 1 ? pieces.slice(0, -1) : pieces;
  });
  return [...new Set(found)].slice(0, 24);
}

/** A message with a smaller share of a query's words has them by chance. */
const RELATED = 1 / 3;
const CANDIDATE_TABS = 40;

/** For what `searchMessages` misses: a model puts words together that no one message holds. */
export function relatedMessages(sql: SqlStorage, bot: string, query: string): Map<string, number> {
  const wanted = parts(query);
  if (!wanted.length) return new Map();
  const rows = sql.exec<{ tab: string; id: number; text: string; card: string | null }>(
    `SELECT m.tab AS tab, m.id AS id, substr(m.text, 1, ?) AS text, m.card AS card, MIN(hit.score) AS score
     FROM (SELECT rowid AS id, bm25(message_terms, 0, 1) AS score FROM message_terms WHERE message_terms MATCH ? ORDER BY score LIMIT ?) hit
     JOIN chat_messages m ON m.id = hit.id JOIN tabs t ON t.id = m.tab
     WHERE m.bot = ? AND t.listed = 1 GROUP BY m.tab ORDER BY score LIMIT ?`,
    INDEXED_CHARS, `scope:${scopeTerm(bot)} AND terms:(${wanted.map((part) => `"${part}"*`).join(" OR ")})`, MATCHES, bot, CANDIDATE_TABS,
  ).toArray();
  const found = rows.map((row) => ({ ...row, words: searchable(row).normalize("NFKC").toLowerCase() }));
  // A model names one thing in several ways, so words that no message has do not count.
  const known = wanted.filter((part) => found.some(({ words }) => words.includes(part)));
  return new Map(found.filter(({ words }) => known.filter((part) => words.includes(part)).length >= known.length * RELATED).map(({ tab, id }) => [tab, id]));
}

export function bestPassage(text: string, query: string, length: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= length) return line;
  const lower = line.toLowerCase();
  const places = lower.length === line.length
    ? parts(query).flatMap((part) => [...lower.matchAll(new RegExp(part, "gu"))].slice(0, 12).map(({ index }) => ({ part, index })))
    : [];
  const holds = (from: number) => new Set(places.filter(({ index }) => index >= from && index < from + length - 40).map(({ part }) => part)).size;
  const best = places.reduce((found, { index }) => {
    const held = holds(index);
    return held > found.held || (held === found.held && index < found.index) ? { held, index } : found;
  }, { held: 0, index: 0 }).index;
  const from = best > 30 ? best - 20 : 0;
  return (from ? "…" : "") + cut(line.slice(from).replace(/^[\uDC00-\uDFFF]/, ""), length);
}

/** Forget the messages `where` names, before they are deleted. */
export function forgetMessages(sql: SqlStorage, where: "bot" | "tab" | "turn", value: string): void {
  sql.exec(`DELETE FROM message_terms WHERE rowid IN (SELECT id FROM chat_messages WHERE ${where} = ? AND id <= (SELECT through FROM message_terms_at))`, value);
}

const EXCERPT = 120;

/** The line around the first place `query` appears in `text`, or its start when the words are apart. */
export function excerpt(text: string, query: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  const lower = line.toLowerCase();
  const wanted = [query.trim().toLowerCase(), ...runs(query)];
  const at = lower.length === line.length ? wanted.map((words) => lower.indexOf(words)).find((i) => i >= 0) ?? 0 : 0;
  const from = at > 40 ? at - 24 : 0;
  const chars = [...line.slice(from)];
  const cut = chars.length > EXCERPT ? chars.slice(0, EXCERPT).join("").trimEnd() + "…" : chars.join("");
  return (from ? "…" : "") + cut.replace(/^[\uDC00-\uDFFF]/, "");
}
