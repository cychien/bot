// Read from the messages themselves and never stored, so a chat that the owner deletes is gone from here at once.
import { dateText, onceAt } from "./automations";
import { type MessageRun, NEEDS_OWNER, tabTitle } from "./clientwire";
import { conversationPage, messageCursor, newestMessage } from "./conversation";
import { messagePreview } from "./messagePreview";
import type { TabId } from "./model";
import { bestPassage, relatedMessages, searchable, searchMessages } from "./messageSearch";
import { type AttachmentRef, type BuckyAnswer, cut, type HarnessId, type OtherChats, type Outcome, type SessionId, type TurnId } from "./wire";

const DAY = 86_400_000;

/** Without the bot's replies: a harness that got them unasked used them for work they did not belong to. */
const LIST = { chats: 8, chars: 1_500, replies: false };
const NEWS = { chats: 3, chars: 800, replies: false };
const LISTED_DAYS = 14;
/** Without it a harness takes the list for all there is, and tells a day by it. */
const MORE = 'More are left out: search_context, kind "conversation", finds them by words, or all of a day\'s by its date.';
const ASKED = 100;
const ANSWERED = 160;

/** A chat that an event began holds the words of others, so it is never listed unasked. One that waited for an event is
 * the owner's own. */
const BY_EVENT = "EXISTS (SELECT 1 FROM turns e WHERE e.session = t.current AND coalesce(e.origin, e.id) GLOB 'e:*' AND (e.wait IS NULL OR t.automation IS NOT NULL))";

const CHATS = `SELECT t.id, t.title,
  EXISTS (SELECT 1 FROM turns w WHERE w.session = t.current AND w.state != 'finished') AS working,
  EXISTS (SELECT 1 FROM chat_messages m WHERE m.tab = t.id AND m.${NEEDS_OWNER}) AS waits
  FROM tabs t WHERE t.bot = ? AND t.listed = 1 AND t.id != ? AND EXISTS (SELECT 1 FROM chat_messages o WHERE o.tab = t.id AND o.role = 'owner')`;

type Chat = { id: TabId; title: string; working: number; waits: number };
type Said = { id: number; role: "owner" | "bot" | "card"; text: string; card: string | null; outcome: string | null; attachments: string | null; run: string | null; at: number };

/** Leaves out what a check printed, as that can quote anyone. */
function said(sql: SqlStorage, tab: TabId, role: "owner" | "bot", order: "ASC" | "DESC"): Said | undefined {
  return sql.exec<Said>(
    `SELECT id, role, substr(text, 1, 1200) AS text, card, outcome, attachments, run, at FROM chat_messages
     WHERE tab = ?1 AND (role = ?2 OR (?2 = 'bot' AND card_id GLOB 'q:*')) AND task IS NULL AND json_extract(run, '$.printed') IS NULL
       AND (text != '' OR card IS NOT NULL OR coalesce(attachments, '[]') != '[]' OR json_extract(outcome, '$.kind') != 'done')
     ORDER BY id ${order} LIMIT 1`, tab, role,
  ).toArray()[0];
}

const outcomeOf = ({ outcome }: Said) => outcome === null ? null : JSON.parse(outcome) as Outcome;

function line(message: Said): string {
  const attachments = message.attachments === null ? [] : JSON.parse(message.attachments) as AttachmentRef[];
  const words = message.card === null ? messagePreview({ role: "bot", text: message.text, card: null, outcome: outcomeOf(message), attachments }) : searchable(message);
  return cut(words, message.role === "owner" ? ASKED : ANSWERED);
}

function speaker({ role, run }: { role: string; run: string | null }): string {
  if (role === "owner") return "Owner";
  const by = run === null ? null : JSON.parse(run) as MessageRun;
  return by ? `Your ${by.kind} ${JSON.stringify(by.title)}` : "You";
}

function state(chat: Chat, outcome: Outcome | null): string | null {
  if (chat.waits) return "waits for the owner";
  if (chat.working) return "still working";
  if (outcome?.kind === "stopped") return "stopped";
  return outcome && outcome.kind !== "done" ? "did not finish" : null;
}

function entry(sql: SqlStorage, chat: Chat, timezone: string, replies: boolean): { at: number; text: string } {
  const first = said(sql, chat.id, "owner", "ASC")!;
  const last = said(sql, chat.id, "owner", "DESC")!;
  const reply = said(sql, chat.id, "bot", "DESC");
  const newest = reply && reply.id > last.id ? reply : last;
  const title = chat.title && chat.title !== tabTitle(first.text) ? JSON.stringify(cut(chat.title, ASKED)) : null;
  const head = [dateText(newest.at, timezone), title, state(chat, newest === reply ? outcomeOf(reply) : null), `cursor ${newest.id}:0`];
  const told = [
    { ...first, by: "Owner" },
    ...(last.id === first.id ? [] : [{ ...last, by: "Owner, last" }]),
    ...(reply && (replies || reply.role === "card" && chat.waits) ? [{ ...reply, by: speaker(reply) }] : []),
  ].sort((a, b) => a.id - b.id).flatMap((message) => line(message) ? [`  ${message.by}: ${line(message)}`] : []);
  return { at: newest.at, text: [`- ${head.filter(Boolean).join(", ")}`, ...told].join("\n") };
}

function list(
  sql: SqlStorage, chats: Chat[], limits: { chats: number; chars: number; replies: boolean }, timezone: string, after = 0,
): { text: string; left: number } | null {
  const entries = chats.map((chat) => entry(sql, chat, timezone, limits.replies)).filter(({ at }) => at > after).sort((a, b) => b.at - a.at);
  const kept: string[] = [];
  let room = limits.chars;
  for (const { text } of entries) {
    if (kept.length === limits.chats || text.length > room) break;
    kept.push(text);
    room -= text.length + 1;
  }
  return kept.length ? { text: kept.join("\n"), left: entries.length - kept.length } : null;
}

export function otherChats(
  sql: SqlStorage, turn: { id: TurnId; bot: string; tab: TabId; session: SessionId; harness: HarnessId; anew: boolean }, now: number, timezone: string,
): OtherChats | null {
  const [told] = turn.anew ? [] : sql.exec<{ others_at: number }>(
    `SELECT others_at FROM turns WHERE session = ? AND harness = ? AND id != ? AND others_at IS NOT NULL AND started_at IS NOT NULL
     ORDER BY queued_at DESC LIMIT 1`, turn.session, turn.harness, turn.id,
  ).toArray();
  const limits = told ? NEWS : LIST;
  const after = told?.others_at ?? now - LISTED_DAYS * DAY;
  const chats = sql.exec<Chat>(
    `${CHATS} AND t.last_activity_at > ? AND NOT ${BY_EVENT} ORDER BY t.last_activity_at DESC, t.id DESC LIMIT ?`, turn.bot, turn.tab, after, limits.chats * 2,
  ).toArray();
  const found = list(sql, chats, limits, timezone, after);
  return found && { text: [`As of ${dateText(now, timezone)}:`, found.text, ...(found.left ? [MORE] : [])].join("\n"), ...(told ? { news: true } : {}) };
}

const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const ON_DAY = { chats: 20, chars: 4_000, replies: true };

function chatsOn(sql: SqlStorage, bot: string, tab: TabId | null, date: string, timezone: string): BuckyAnswer {
  const next = new Date(Date.parse(`${date}T00:00Z`) + DAY).toISOString().slice(0, 10);
  const [from, to] = [date, next].map((day) => onceAt({ at: `${day}T00:00`, timezone })) as [number, number];
  const chats = sql.exec<Chat>(
    `${CHATS} AND t.last_activity_at >= ? AND EXISTS (SELECT 1 FROM chat_messages d WHERE d.tab = t.id AND d.role = 'owner' AND d.at >= ? AND d.at < ?)
     ORDER BY t.last_activity_at DESC, t.id DESC LIMIT ?`, bot, tab ?? "", from, from, to, ON_DAY.chats * 2,
  ).toArray();
  const found = list(sql, chats, ON_DAY, timezone);
  if (!found) return { ok: true, text: `The owner wrote in no other chat on ${date}.` };
  return { ok: true, text: `Your other chats that the owner wrote in on ${date}, as they stand now:\n${found.text}${found.left ? `\n${found.left} more are left out.` : ""}` };
}

const PASSAGE = 200;
/** Read along with a found message, as the ones after it can change what it says. */
const FOLLOWING = 3;

export function findChats(
  sql: SqlStorage, bot: string, tab: TabId | null, { query, limit }: { query: string; limit: number }, timezone: string, url: (tab: TabId) => string,
): BuckyAnswer {
  if (DATE.test(query)) return chatsOn(sql, bot, tab, query, timezone);
  const found = new Map([...searchMessages(sql, bot, query)].sort(([, a], [, b]) => b - a));
  for (const [id, message] of relatedMessages(sql, bot, query)) if (!found.has(id)) found.set(id, message);
  const chats = [];
  for (const [id, message] of found) {
    if (chats.length === limit) break;
    const [chat] = id === tab ? [] : sql.exec<{ title: string; begun_by: string | null }>(
      `SELECT t.title, CASE WHEN ${BY_EVENT} THEN (SELECT n.text FROM chat_messages n WHERE n.tab = t.id AND n.role = 'note' ORDER BY n.id LIMIT 1) END AS begun_by
       FROM tabs t WHERE t.id = ? AND t.bot = ? AND t.listed = 1`, id, bot,
    ).toArray();
    if (!chat) continue;
    const hit = sql.exec<{ role: string; text: string; card: string | null; run: string | null; at: number }>("SELECT role, text, card, run, at FROM chat_messages WHERE id = ?", message).one();
    const { through } = sql.exec<{ through: number | null }>(
      "SELECT MAX(id) AS through FROM (SELECT id FROM chat_messages WHERE tab = ? AND id > ? AND role IN ('owner', 'bot') ORDER BY id LIMIT ?)", id, message, FOLLOWING,
    ).one();
    const last = said(sql, id, "bot", "DESC");
    chats.push({
      title: chat.title, url: url(id), at: dateText(hit.at, timezone), ...(chat.begun_by === null ? {} : { begun_by: chat.begun_by }),
      found: `${speaker(hit)}: ${bestPassage(searchable(hit), query, PASSAGE)}`,
      ...(last && last.id > message && line(last) ? { ends: `${speaker(last)}: ${line(last)}` } : {}),
      cursor: `${through ?? message}:0`,
    });
  }
  return { ok: true, text: JSON.stringify(chats.length ? { chats } : { chats, note: "No other chat has this. Try other words once, then say that you found nothing." }) };
}

export const NOT_THEIRS = { ok: false, text: "This work did not begin in a chat with the owner, so it cannot look into them. Go by what it came with and by your settings." };
export const GONE = { ok: false, text: 'That message is gone. Call read_conversation without arguments for this chat, or find another chat with search_context, kind "conversation".' };

export interface ChatPlace {
  tab: TabId;
  session: SessionId;
  title: string;
}

export function placeInOtherChat(sql: SqlStorage, bot: string, tab: TabId, args: Record<string, unknown>): ChatPlace | "gone" | null {
  const cursor = messageCursor(args.cursor)?.id;
  const message = cursor ?? (typeof args.file === "string" ? Number(args.file.split(".")[0]) : 0);
  if (!Number.isSafeInteger(message) || message < 1) return null;
  const [at] = sql.exec<{ tab: TabId }>("SELECT tab FROM chat_messages WHERE id = ? AND bot = ?", message, bot).toArray();
  if (at?.tab === tab) return null;
  if (!at) return cursor === undefined ? null : "gone";
  const [place] = sql.exec<{ tab: TabId; session: SessionId; title: string }>("SELECT id AS tab, current AS session, title FROM tabs WHERE id = ? AND listed = 1 AND current IS NOT NULL", at.tab).toArray();
  return place ?? "gone";
}

/** Long messages are cut, so that one page shows the course of the chat. */
const PAGE = { chars: 6_000, perMessage: 1_500 };

export function readOtherChat(sql: SqlStorage, place: ChatPlace, cursor: unknown, url: string, timezone: string): BuckyAnswer {
  const from = messageCursor(cursor);
  const page = from && conversationPage(sql, place.tab, place.session, from, { ...PAGE, timezone });
  if (!page?.messages.length) return GONE;
  const newest = newestMessage(sql, place.tab, place.session);
  return { ok: true, text: JSON.stringify({ chat: { title: place.title, url }, ...page, ...(newest > page.messages[0]!.id ? { newest: `${newest}:0` } : {}) }) };
}
