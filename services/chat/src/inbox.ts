import { cardLine } from "./catalog";
import { cardInbox, type InboxItem, type InboxPage, type Need, NEEDS_OWNER, storedCard } from "./clientwire";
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
  sql.exec(`UPDATE chat_messages SET inbox = 'routine', inbox_read = 1 WHERE id IN (
    SELECT MIN(m.id) FROM chat_messages m JOIN turns t ON t.id = m.turn
    WHERE m.role = 'bot' AND m.turn GLOB 'r:*' AND t.silent_completion = 0
      AND json_extract(m.outcome, '$.kind') = 'done' AND trim(m.text) != '' GROUP BY m.turn)`);
}

export function unreadCount(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_messages WHERE inbox IS NOT NULL AND inbox_read = 0").one().n;
}

const NEEDS_SENT = 100;

/** What needs the owner now, the newest first. */
export function needs(sql: SqlStorage): Need[] {
  return sql.exec<{ id: number; bot: string; tab: string; kind: Need["kind"] }>(
    `SELECT m.id, m.bot, m.tab, m.inbox AS kind FROM chat_messages m INDEXED BY chat_messages_needs JOIN tabs t ON m.tab = t.id AND m.bot = t.bot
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
  const lines = text.slice(0, 1200).split("\n").map(line => line.trim()
    .replace(/!?\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)/g, "$1")
    .replace(/^(?:#{1,6}|>)\s+/, "").replace(/^[-*+]\s+/, "• ")
    .replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim()).filter(Boolean);
  if (lines.length) return cut(lines.slice(0, 4).join("\n") + (lines.length > 4 ? "…" : ""), 320);
  if (row.kind !== "error") return row.title || "View result";
  if (outcome?.kind === "limited") return "The usage limit was reached.";
  if (outcome?.kind === "in-terminal") return "The session is open in a terminal.";
  return "The run was interrupted.";
}

export function inboxPage(sql: SqlStorage, before: number, actions: boolean): InboxPage {
  const limit = 40;
  const filter = actions ? `AND ${NEEDS_OWNER}` : "";
  const rows = sql.exec<Entry>(
    `SELECT m.id, m.bot, m.tab, coalesce(json_extract(m.run, '$.title'), t.title) AS title, m.inbox AS kind, substr(m.text,1,1200) AS text, m.card, m.outcome, m.at, m.inbox_read
     FROM chat_messages m JOIN tabs t ON m.tab = t.id AND m.bot = t.bot
     WHERE m.inbox IS NOT NULL AND m.id < ? ${filter} ORDER BY m.id DESC LIMIT ?`,
    before, limit + 1,
  ).toArray();
  return {
    items: rows.slice(0, limit).map(row => ({
      id: row.id, bot: row.bot, tab: row.tab, title: row.title, at: row.at, kind: row.kind, summary: summary(row), read: !!row.inbox_read,
    })),
    more: rows.length > limit,
  };
}
