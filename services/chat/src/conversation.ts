import { BUILT_IN } from "./abilityFormat";
import { storedCard } from "./clientwire";
import { attachmentRefs, type BuckyAnswer, type Handoff } from "./wire";

export type ConversationRow = { id: number; role: string; text: string; card: string | null; attachments: string | null };

function files(row: ConversationRow) {
  return row.attachments ? attachmentRefs(JSON.parse(row.attachments)) ?? [] : [];
}

export function conversationMessage(row: ConversationRow): { role: "owner" | "bot"; text: string } {
  const role = row.role === "owner" ? "owner" : "bot";
  const card = row.card && storedCard(JSON.parse(row.card));
  if (card && !("note" in card) && card.ability === BUILT_IN && card.card === "question") {
    const { question, context, options, multi } = card.data;
    return { role, text: JSON.stringify({ question, context, options, multi }) };
  }
  const refs = files(row).map(({ name, size }, i) => ({ file: `${row.id}.${i + 1}`, name, size }));
  if (!refs.length) return { role, text: row.text };
  const attached = `Files in order (open each with bucky.read_conversation using its file ID): ${JSON.stringify(refs)}`;
  return { role, text: row.text ? row.text + "\n" + attached : attached };
}

const visible = `tab = ? AND session = ? AND (
  context_seq IS NOT NULL OR
  ((card_id LIKE 'q:%' OR (role IN ('owner','bot') AND attachments IS NOT NULL AND attachments != '[]'))
    AND EXISTS (SELECT 1 FROM turns t WHERE t.id = chat_messages.turn AND t.session = chat_messages.session
      AND t.state = 'finished' AND (t.started_at IS NOT NULL OR json_extract(t.outcome, '$.kind') = 'done')))
)`;

const PAGE_CHARS = 12_000;

export function withEarlierReferences(sql: SqlStorage, tab: string, session: string, through: number, handoff: Handoff | null): Handoff | null {
  const rows = sql.exec<ConversationRow>(
    `SELECT id, role, '' AS text, card, attachments FROM chat_messages
     WHERE ${visible} AND (context_seq IS NULL OR context_seq <= ?)
     AND (card_id LIKE 'q:%' OR (attachments IS NOT NULL AND attachments != '[]')) ORDER BY id DESC LIMIT 20`,
    tab, session, through,
  );
  const refs: string[] = [];
  let left = PAGE_CHARS;
  for (const row of rows) {
    const { role, text } = conversationMessage(row);
    if (!text) continue;
    const line = (role === "owner" ? "Owner: " : "Assistant: ") + text;
    if (line.length > left) break;
    refs.push(line);
    left -= line.length + 1;
  }
  if (!refs.length) return handoff;
  return { ...handoff, kind: handoff?.kind ?? (through ? "delta" : "seed"), messages: handoff?.messages ?? [], omitted: handoff?.omitted ?? 0, references: refs.reverse().join("\n") };
}

export function readConversation(sql: SqlStorage, tab: string, session: string, args: Record<string, unknown>): BuckyAnswer {
  if (Object.keys(args).some(k => k !== "file" && k !== "cursor") || (args.file !== undefined && args.cursor !== undefined)) {
    return { ok: false, text: "Use no arguments, a file ID, or a page cursor." };
  }
  if (args.file !== undefined) {
    const match = typeof args.file === "string" && /^([1-9]\d{0,15})\.([1-9]\d?)$/.exec(args.file);
    const row = match && sql.exec<ConversationRow>(`SELECT id, role, text, card, attachments FROM chat_messages WHERE ${visible} AND id = ?`, tab, session, Number(match[1])).toArray()[0];
    const attachment = match && row && files(row)[Number(match[2]) - 1];
    return attachment ? { ok: true, text: "", attachment } : { ok: false, text: "No such file in this conversation. Read the conversation for file IDs." };
  }

  const cursor = args.cursor === undefined ? `${Number.MAX_SAFE_INTEGER}:0` : args.cursor;
  const match = typeof cursor === "string" && /^([1-9]\d{0,15}):(\d{1,8})$/.exec(cursor);
  if (!match) return { ok: false, text: "Use the next cursor returned by read_conversation." };
  const before = Number(match[1]);
  const rows = sql.exec<ConversationRow>(`SELECT id, role, text, card, attachments FROM chat_messages WHERE ${visible} AND id <= ? ORDER BY id DESC LIMIT 21`, tab, session, before);
  const messages = [];
  let next: string | null = null;
  let left = PAGE_CHARS;
  for (const row of rows) {
    const offset = row.id === before ? Number(match[2]) : 0;
    if (messages.length === 20 || left < 2) {
      next = `${row.id}:${offset}`;
      break;
    }
    const { role, text } = conversationMessage(row);
    if (offset > text.length || /[\uDC00-\uDFFF]/.test(text[offset] ?? "")) return { ok: false, text: "Invalid page cursor." };
    let end = Math.min(text.length, offset + left);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    messages.push({ id: row.id, role, text: text.slice(offset, end), offset });
    if (end < text.length) {
      next = `${row.id}:${end}`;
      break;
    }
    left -= end - offset;
  }
  return { ok: true, text: JSON.stringify({ messages, next }) };
}
