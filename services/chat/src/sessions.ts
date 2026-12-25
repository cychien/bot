import { storedCard, tabTitle } from "./clientwire";
import { excerpt, searchMessages } from "./messageSearch";
import { messagePreview } from "./messagePreview";
import { SNAPSHOT_CONVERSATIONS, SNAPSHOT_TABS } from "./sessionLimits";

/** A bot's sessions as a device lists them. A tab is `listed` once the owner spoke in it or the bot wrote there for them:
 * a tab just opened is not, and neither is an automation's run, which Run history keeps instead. */

export const SESSION_PAGE = 40;
/** Whether a tab is listed, from what it holds. */
export const LISTED = `(EXISTS (SELECT 1 FROM chat_messages m WHERE m.tab = tabs.id AND (m.role = 'owner' OR (tabs.automation IS NULL AND (m.role IN ('bot', 'card') OR m.inbox IS NOT NULL))))
  OR EXISTS (SELECT 1 FROM sessions s WHERE s.id = tabs.current AND s.writer = 'terminal'))`;

export type SessionList = "history" | "runs";
export type SessionRow = { id: string; at: number; message: number | null };

const SCOPE: Record<SessionList, string> = { history: "listed = 1", runs: "automation IS NOT NULL" };

export const SESSION_INDEXES = [
  "CREATE INDEX IF NOT EXISTS tabs_listed ON tabs (bot, last_activity_at DESC, id DESC) WHERE listed = 1",
  "CREATE INDEX IF NOT EXISTS tabs_runs ON tabs (bot, last_activity_at DESC, id DESC) WHERE automation IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS tabs_open ON tabs (bot, last_activity_at DESC) WHERE closed_at IS NULL",
];

export function sessionCursor(value: string | null): { at: number; id: string } | null {
  const match = value && /^(\d{1,16}):([\w:.-]{1,80})$/.exec(value);
  return match ? { at: Number(match[1]), id: match[2]! } : null;
}

export function sessionPage(sql: SqlStorage, bot: string, list: SessionList, before: { at: number; id: string } | null, query: string): { rows: SessionRow[]; next: string | null } {
  const cursor = before ?? { at: Number.MAX_SAFE_INTEGER, id: "" };
  const words = query.trim();
  const found = words ? searchMessages(sql, bot, words) : null;
  const rows = sql.exec<{ id: string; at: number }>(
    `SELECT id, last_activity_at AS at FROM tabs
     WHERE bot = ? AND ${SCOPE[list]} AND (last_activity_at, id) < (?, ?)
       ${found ? "AND (id IN (SELECT value FROM json_each(?)) OR instr(lower(title), ?) > 0)" : ""}
     ORDER BY last_activity_at DESC, id DESC LIMIT ?`,
    bot, cursor.at, cursor.id, ...(found ? [JSON.stringify([...found.keys()]), words.toLowerCase()] : []), SESSION_PAGE + 1,
  ).toArray();
  const page = rows.slice(0, SESSION_PAGE).map((row) => ({ ...row, message: found?.get(row.id) ?? null }));
  const last = page.at(-1);
  return { rows: page, next: rows.length > SESSION_PAGE && last ? `${last.at}:${last.id}` : null };
}

/** What a list says under a session's name: where the search found it, else what was said last. */
export function sessionLine(sql: SqlStorage, row: SessionRow, query: string): string {
  const m = sql.exec<{ role: string; text: string; card: string | null; outcome: string | null; attachments: string | null }>(
    row.message === null
      ? `SELECT role, substr(text, 1, 600) AS text, card, outcome, attachments FROM chat_messages
         WHERE tab = ? AND role IN ('owner', 'bot', 'card') AND coalesce(json_extract(card, '$.card'), '') != 'change'
           AND (text != '' OR card IS NOT NULL OR coalesce(attachments, '[]') != '[]' OR (json_extract(outcome, '$.kind') = 'stopped' AND json_extract(outcome, '$.by') IS NULL))
         ORDER BY id DESC LIMIT 1`
      : "SELECT role, text, card, outcome, attachments FROM chat_messages WHERE id = ?",
    row.message ?? row.id,
  ).toArray()[0];
  if (!m) return "";
  const card = m.card === null ? null : storedCard(JSON.parse(m.card));
  if (card && "note" in card) return card.note;
  const line = messagePreview({
    role: m.role as "owner" | "bot" | "card", text: m.text, card,
    outcome: m.outcome === null ? null : JSON.parse(m.outcome), attachments: m.attachments === null ? [] : JSON.parse(m.attachments),
  });
  return row.message === null ? line.slice(0, 200) : excerpt(line, query);
}

/** The open tabs a snapshot carries, and which of them bring messages. One that works, asks something or is in a
 * terminal is always there, however long ago the owner used it. */
export function snapshotTabs(sql: SqlStorage): { tabs: Set<string>; conversations: Set<string> } {
  const urgent = sql.exec<{ id: string }>(
    `SELECT tab AS id FROM sessions WHERE writer = 'terminal'
     UNION SELECT s.tab FROM turns t JOIN sessions s ON s.id = t.session WHERE t.state != 'finished'
     UNION SELECT tab FROM chat_messages WHERE inbox IN ('question', 'approval')`,
  ).toArray().map(({ id }) => id);
  const tabs = new Set(urgent);
  const conversations = new Set(urgent);
  for (const { name } of sql.exec<{ name: string }>("SELECT name FROM projects").toArray()) {
    const main = `main:${name}`;
    tabs.add(main);
    conversations.add(main);
    sql.exec<{ id: string }>("SELECT id FROM tabs WHERE bot = ? AND closed_at IS NULL ORDER BY last_activity_at DESC LIMIT ?", name, SNAPSHOT_TABS)
      .toArray().forEach(({ id }, i) => {
        tabs.add(id);
        if (i < SNAPSHOT_CONVERSATIONS) conversations.add(id);
      });
  }
  return { tabs, conversations };
}

/** Once: a tab used to hold several conversations, all but the last out of sight. Each becomes a session of its own, and
 * Main takes its name from what was said in it, as every other session does. */
export function separateConversations(sql: SqlStorage): void {
  const renamed = new Set<string>();
  // "New conversation" pressed and nothing said since: the tab goes back to what was said last.
  sql.exec(
    `UPDATE tabs SET current = coalesce((SELECT m.session FROM chat_messages m JOIN sessions s ON s.id = m.session
         WHERE m.tab = tabs.id AND s.tab = tabs.id AND m.role IN ('owner', 'bot') ORDER BY m.id DESC LIMIT 1), current)
     WHERE EXISTS (SELECT 1 FROM sessions s WHERE s.id = tabs.current AND s.fresh = 1 AND s.writer = 'chat')
       AND NOT EXISTS (SELECT 1 FROM turns WHERE turns.session = tabs.current)`,
  );
  const earlier = sql.exec<{ session: string; tab: string; bot: string; automation: string | null; first: number; last: number }>(
    `SELECT s.id AS session, t.id AS tab, t.bot, t.automation, MIN(m.at) AS first, MAX(m.at) AS last
     FROM tabs t JOIN sessions s ON s.tab = t.id JOIN chat_messages m ON m.tab = t.id AND m.session = s.id
     WHERE s.id IS NOT t.current AND s.writer = 'chat' AND m.role IN ('owner', 'bot')
       AND NOT EXISTS (SELECT 1 FROM turns WHERE turns.session = s.id AND turns.state != 'finished')
     GROUP BY s.id ORDER BY MIN(m.id)`,
  ).toArray();
  for (const { session, tab, bot, automation, first, last } of earlier) {
    const id = crypto.randomUUID();
    const said = firstSaid(sql, tab, session);
    sql.exec(
      "INSERT INTO tabs (id, bot, title, current, main, created_at, last_activity_at, closed_at, automation) VALUES (?, ?, ?, ?, 0, ?, ?, NULL, ?)",
      id, bot, said, session, first, last, automation,
    );
    sql.exec("UPDATE sessions SET tab = ? WHERE id = ?", id, session);
    sql.exec("UPDATE chat_messages SET tab = ? WHERE tab = ? AND session = ?", id, tab, session);
    // The tab was named after its first conversation, which has just left it.
    if (!renamed.has(tab)) {
      renamed.add(tab);
      const { title, current } = sql.exec<{ title: string; current: string | null }>("SELECT title, current FROM tabs WHERE id = ?", tab).one();
      if (title === said && current !== null) sql.exec("UPDATE tabs SET title = ? WHERE id = ?", firstSaid(sql, tab, current) || title, tab);
    }
  }
  sql.exec("DELETE FROM chat_messages WHERE role = 'divider'");
  // Shutting a tab is each device's own business now; only an automation's run is still put away for all of them.
  sql.exec("UPDATE tabs SET closed_at = NULL WHERE automation IS NULL");
  for (const { id, current } of sql.exec<{ id: string; current: string | null }>("SELECT id, current FROM tabs WHERE main = 1 AND title IN ('', 'Main')").toArray()) {
    sql.exec("UPDATE tabs SET title = ? WHERE id = ?", current === null ? "" : firstSaid(sql, id, current), id);
  }
  sql.exec(`UPDATE tabs SET last_activity_at = max(last_activity_at, coalesce((SELECT MAX(at) FROM chat_messages m WHERE m.tab = tabs.id AND m.role IN ('owner', 'bot', 'card')), 0))`);
  sql.exec(`UPDATE tabs SET listed = ${LISTED}`);
  // The gap makes every device ask for a fresh snapshot, as its own copy still holds the tabs as they were.
  const { seq } = sql.exec<{ seq: number }>("SELECT coalesce(MAX(seq), 0) + 2 AS seq FROM events").one();
  sql.exec("DELETE FROM events");
  sql.exec("INSERT INTO events (seq, bot, body, at) VALUES (?, '', '{\"kind\":\"sessions\"}', ?)", seq, Date.now());
}

function firstSaid(sql: SqlStorage, tab: string, session: string): string {
  const row = sql.exec<{ text: string; attachments: string | null }>(
    "SELECT substr(text, 1, 400) AS text, attachments FROM chat_messages WHERE tab = ? AND session = ? AND role = 'owner' ORDER BY id LIMIT 1", tab, session,
  ).toArray()[0];
  if (!row) return "";
  return tabTitle(row.text) || (row.attachments ? (JSON.parse(row.attachments) as { name: string }[])[0]?.name ?? "" : "");
}
