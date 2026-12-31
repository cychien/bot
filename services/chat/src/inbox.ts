import { cardLine } from "./catalog";
import { cardInbox, type InboxItem, type InboxPage, type Need, NEEDS_OWNER, storedCard } from "./clientwire";
import { plainLines } from "./plainLine";
import { cut, NATIVE_CONTINUATION, type Outcome } from "./wire";

type Kind = InboxItem["kind"];

export function backfillInbox(sql: SqlStorage): void {
  for (const row of sql.exec<{ id: number; card: string }>(
    "SELECT id, card FROM chat_messages WHERE card IS NOT NULL AND json_extract(card, '$.state') = 'open'",
  ).toArray()) {
    const card = storedCard(JSON.parse(row.card));
    if (card && !("note" in card)) {
      const kind = cardInbox(card);
      if (kind) sql.exec("UPDATE chat_messages SET inbox = ? WHERE id = ?", kind, row.id);
    }
  }
  sql.exec("UPDATE chat_messages SET inbox = 'approval' WHERE id IN (SELECT message FROM asks WHERE decided = 0)");
}

const UNREAD = "inbox IS NOT NULL AND inbox_read = 0";
const BLOCKING = `SELECT id FROM chat_messages INDEXED BY chat_messages_blockers WHERE ${NEEDS_OWNER}`;
/** What the owner has not read yet, and what needs them, read or not. */
const LISTED = `${BLOCKING} UNION ALL SELECT id FROM chat_messages INDEXED BY chat_messages_unread WHERE ${UNREAD}`;

export function listedCount(sql: SqlStorage): number {
  return sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM chat_messages m JOIN tabs t ON m.tab = t.id AND m.bot = t.bot WHERE m.id IN (${LISTED})`).one().n;
}

/** Marks one item read, or all up to it. Returns the chats it was in, each with how far nothing unread is left there:
 * to the end of the newest turn that was read. */
export function readItems(sql: SqlStorage, id: number, through: boolean): { bot: string; tab: string; last: number }[] {
  const read = sql.exec<{ bot: string; tab: string }>(
    `UPDATE chat_messages SET inbox_read = 1 WHERE ${UNREAD} AND id ${through ? "<=" : "="} ? RETURNING bot, tab`, id,
  ).toArray();
  return [...new Map(read.map((item) => [item.tab, item.bot]))].map(([tab, bot]) => {
    const { last } = sql.exec<{ last: number | null }>(
      `SELECT MAX(m.id) AS last FROM chat_messages m JOIN (
         SELECT id, turn FROM chat_messages WHERE tab = ?1 AND inbox IS NOT NULL
           AND id < COALESCE((SELECT MIN(id) FROM chat_messages WHERE tab = ?1 AND ${UNREAD}), ?2) ORDER BY id DESC LIMIT 1
       ) item ON m.tab = ?1 AND m.id >= item.id AND (m.id = item.id OR m.turn = item.turn)`, tab, Number.MAX_SAFE_INTEGER,
    ).one();
    return { bot, tab, last: last ?? 0 };
  });
}

const NEEDS_SENT = 100;

/** What needs the owner now, the newest first. */
export function needs(sql: SqlStorage): Need[] {
  return sql.exec<{ id: number; bot: string; tab: string; kind: Need["kind"] }>(
    `SELECT m.id, m.bot, m.tab, m.inbox AS kind FROM chat_messages m INDEXED BY chat_messages_blockers JOIN tabs t ON m.tab = t.id AND m.bot = t.bot
     WHERE ${NEEDS_OWNER} ORDER BY m.id DESC LIMIT ?`, NEEDS_SENT,
  ).toArray();
}

type Entry = {
  id: number;
  bot: string;
  tab: string;
  title: string;
  kind: Kind;
  text: string;
  card: string | null;
  outcome: string | null;
  at: number;
  inbox_read: number;
};

function summary(row: Entry): string {
  const card = row.card && storedCard(JSON.parse(row.card));
  if (card && !("note" in card)) return cut(cardLine(card), 320);
  if (row.kind === "approval") return cut(row.text.split("\n")[0]!, 320);
  const outcome = row.outcome ? JSON.parse(row.outcome) as Outcome : null;
  if (outcome?.kind === "native-required") return NATIVE_CONTINUATION;
  const text = outcome?.kind === "error" ? outcome.message.trim() || row.text : row.text;
  const lines = plainLines(text);
  if (lines.length) return cut(lines.slice(0, 4).join("\n") + (lines.length > 4 ? "…" : ""), 320);
  if (row.kind !== "error") return row.title || "View result";
  if (outcome?.kind === "limited") return "The usage limit was reached.";
  if (outcome?.kind === "in-terminal") return "The session is open in a terminal.";
  return "The run was interrupted.";
}

export function inboxPage(sql: SqlStorage, before: number, actions: boolean): InboxPage {
  const limit = 40;
  const rows = sql.exec<Entry>(
    `SELECT m.id, m.bot, m.tab, coalesce(json_extract(m.run, '$.title'), t.title) AS title, m.inbox AS kind, substr(m.text,1,1200) AS text, m.card, m.outcome, m.at, m.inbox_read
     FROM chat_messages m JOIN tabs t ON m.tab = t.id AND m.bot = t.bot
     WHERE m.id IN (${actions ? BLOCKING : LISTED}) AND m.id < ? ORDER BY m.id DESC LIMIT ?`,
    before, limit + 1,
  ).toArray();
  return {
    items: rows.slice(0, limit).map(row => ({
      id: row.id, bot: row.bot, tab: row.tab, title: row.title, at: row.at, kind: row.kind, summary: summary(row), read: !!row.inbox_read,
    })),
    more: rows.length > limit,
  };
}
