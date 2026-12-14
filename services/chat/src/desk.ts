// The Desk: one Durable Object for the owner. It holds the projects (each a topic and a Sprite), the sessions in them,
// the turns on their way to a Sprite's box, the boxes' WebSockets, schedules, and the approval cards. It decides nothing
// about the work: every owner message is a turn for Claude Code, and Claude Code decides what to do. The Desk routes,
// delivers, wakes, and paints.
//
//   Telegram -> Worker -> receive()      persist the turn, answer the webhook with the ack, dispatch
//   box -> WebSocket -> webSocketMessage  apply durable frames (monotonic), paint progress, send the reply
//   gateway -> ChatRpc -> notice()        approval cards; a decision wakes an idle session with a turn
//   relay -> ChatRpc -> landWork()        land work for a repository: the box that holds it runs the land runner's drain
//   alarm()                               painting, doorbell retries, schedules, the usage limit, topics
//
// One object, because one owner sends a few messages an hour and every path above touches the same few rows: a second
// object would add a hop to every event for no concurrency anyone needs. Box links are hibernatable WebSockets, so an
// idle month costs no duration. In phase 1 it holds only box links and land work: no turns, topics, schedules, or cards.
import { DurableObject } from "cloudflare:workers";
import type { Notice } from "../../gateway/src/contract";
import { type BotView, type CardView, type EventBody, type MessageView, type Role, SNAPSHOT_MESSAGES, type ServerFrame, type TurnView, parseClientFrame } from "./clientwire";
import type { Env } from "./env";
import {
  type BotState,
  type Command,
  DOORBELL_TRIES,
  type Inbound,
  NOTHING_SHOWN,
  type Project,
  RING_AGAIN_MS,
  type Session,
  type Shown,
  type Turn,
  type TurnState,
  advance,
  botId,
  busy,
  doorbellUrl,
  isOrigin,
  keepSteps,
  limitedUntil,
  plan,
  reach,
  resendOnHello,
  said,
} from "./model";
import { PHASE } from "./phase";
import {
  REPAINT_MS,
  type PaintStep,
  approvalCard,
  clock,
  decidedCard,
  escape,
  paintSteps,
  painted,
  projectList,
  scheduleList,
  shortId,
  statusReport,
  usageReport,
  view,
  waitingLine,
  clientCard,
} from "./render";
import type { LandReview } from "../../relay/src/env";
import { type PushSubscription, type Vapid, sendPush } from "./webpush";
import { type Schedule, cronProblem, dueFire, fireTurnId, nextFire, startOfDay } from "./schedule";
import { type Answer, type Button, TELEGRAM_TIMEOUT_MS, Telegram } from "./telegram";
import { type AttachmentRef, type BoxFrame, type DeskFrame, type Outcome, type TurnFrame, type SessionId, type SessionRef, type Step, type TurnUsage, WIRE_VERSION, cut, parseBoxFrame } from "./wire";

/** The webhook's acknowledgement, which the Worker turns into the 200 that carries a reaction. */
export interface Ack {
  chat: number;
  message: number;
  emoji: "👀" | "⏳";
}

/** What a hibernated socket remembers: the Sprite (and so the project) on the other end, the bot token it connected
 * with, and when the gateway last said that token still names that Sprite. */
interface Attachment {
  sprite: string;
  token: string;
  checkedAt: number;
}

/** A signed-in client device's socket: its session token, checked with the gateway as a box's bot token is. */
interface ClientAttachment {
  client: true;
  token: string;
  checkedAt: number;
  focus?: string | null;
}

const CLIENT_TAG = "client";

/** The one owner today; the Desk's name carries it, so a second owner gets a separate Desk with no data to move. */
export const OWNER = "owner";

export const UPDATE_TTL_MS = 24 * 3600_000;
/** Telegram's pace for one chat: about one message a second, and a draft update about three times a second. */
export const MESSAGE_GAP_MS = 1000;
export const DRAFT_GAP_MS = 350;
/** A failed call that named no retry_after waits this long. One Telegram refused GIVE_UP_AFTER times is given up:
 * a draft, an edit, or a reaction counts as shown; a post settles its turn, card, or note unshown. */
export const FAILED_GAP_MS = 5000;
export const GIVE_UP_AFTER = 3;
export const TOPIC_RETRY_MS = 30_000;
const DOORBELL_TIMEOUT_MS = 30_000;
/** A revoked bot token stops being served within this long. */
export const TOKEN_RECHECK_MS = 5 * 60_000;
/** How long a device may stay away and still catch up event by event instead of from a snapshot. */
export const EVENT_TTL_MS = 30 * 24 * 3600_000;
/** A paint the object did not live to finish is resumed by the alarm after one Telegram call's longest wait. */
const PAINT_STALL_MS = TELEGRAM_TIMEOUT_MS;

/** The order the per-chat budget is spent in when several things want to paint at once. */
export const PRIORITY = { final: 0, card: 1, started: 2, progress: 3, draft: 4 } as const;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS updates (id INTEGER PRIMARY KEY, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS projects (name TEXT PRIMARY KEY, sprite TEXT NOT NULL UNIQUE, chat INTEGER NOT NULL,
     topic INTEGER, url TEXT NOT NULL, current TEXT, last_activity_at INTEGER, rang_at INTEGER, rings INTEGER NOT NULL DEFAULT 0,
     told TEXT, created_at INTEGER NOT NULL, repos TEXT NOT NULL DEFAULT '[]', land_due INTEGER)`,
  `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, project TEXT NOT NULL, created_at INTEGER NOT NULL,
     last_turn_at INTEGER NOT NULL, fresh INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, session TEXT NOT NULL, project TEXT NOT NULL, text TEXT NOT NULL,
     message INTEGER, state TEXT NOT NULL, outcome TEXT, reply TEXT, usage TEXT, queued_at INTEGER NOT NULL, started_at INTEGER,
     finished_at INTEGER, shown TEXT NOT NULL, steps TEXT NOT NULL, painted_at INTEGER, settled INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS turns_session ON turns (session, queued_at)`,
  `CREATE INDEX IF NOT EXISTS turns_open ON turns (settled, state)`,
  `CREATE TABLE IF NOT EXISTS messages (chat INTEGER NOT NULL, message_id INTEGER NOT NULL, session TEXT NOT NULL,
     PRIMARY KEY (chat, message_id))`,
  `CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, chat INTEGER NOT NULL, topic INTEGER NOT NULL, session TEXT,
     original TEXT NOT NULL, html TEXT NOT NULL, button TEXT, message_id INTEGER, shown_html TEXT, shown_button INTEGER,
     created_at INTEGER NOT NULL, settled INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, chat INTEGER NOT NULL, topic INTEGER NOT NULL,
     html TEXT NOT NULL, reply_to INTEGER, message_id INTEGER, settled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, cron TEXT NOT NULL, text TEXT NOT NULL, project TEXT NOT NULL,
     last_fired_at INTEGER, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS budget (chat INTEGER PRIMARY KEY, next_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS land_events (id TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, device TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, bot TEXT NOT NULL, session TEXT, role TEXT NOT NULL,
     text TEXT NOT NULL, turn TEXT, outcome TEXT, client_id TEXT UNIQUE, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS chat_messages_bot ON chat_messages (bot, id)`,
  `CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, bot TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL)`,
];

/** Columns added after a table first shipped; each is added once, to an object made before it. */
const ADDED_COLUMNS = [
  ["projects", "repos", "TEXT NOT NULL DEFAULT '[]'"],
  ["projects", "land_due", "INTEGER"],
  ["projects", "label", "TEXT"],
  ["projects", "job", "TEXT"],
  ["projects", "state", "TEXT"],
  ["projects", "made_by", "TEXT"],
  ["chat_messages", "attachments", "TEXT"],
  ["turns", "attachments", "TEXT"],
  ["chat_messages", "card", "TEXT"],
  ["chat_messages", "card_id", "TEXT"],
] as const;

/** How long a land event id is remembered, to show a frame resent after a reconnect once. */
export const LAND_EVENT_TTL_MS = 7 * 24 * 3600_000;

type Row = Record<string, SqlStorageValue>;

interface Card {
  id: string;
  chat: number;
  topic: number;
  session: SessionId | null;
  original: string;
  html: string;
  button: Button | null;
  message: number | null;
  shownHtml: string | null;
  shownButton: boolean;
  createdAt: number;
}

interface Note {
  id: number;
  chat: number;
  topic: number;
  html: string;
  replyTo: number | null;
  createdAt: number;
}

/** One Telegram call the painter could make now or later, and what to store when it succeeds. */
interface Job {
  key: string;
  chat: number;
  priority: number;
  at: number;
  /** Not before this (a progress edit waits REPAINT_MS after the last paint of its turn). */
  eligibleAt: number;
  gap: number;
  run(): Promise<Answer<unknown>>;
  done(result: unknown, now: number): void;
  /** Telegram refused the call for good. */
  abandon(now: number): void;
}

function json<T>(value: SqlStorageValue): T {
  return JSON.parse(value as string) as T;
}

function num(value: SqlStorageValue): number | null {
  return value === null ? null : Number(value);
}

/** sendMessageDraft names a draft with a non-zero integer; one per turn, from its id. */
export function draftId(turn: string): number {
  let h = 0;
  for (let i = 0; i < turn.length; i++) h = (Math.imul(h, 31) + turn.charCodeAt(i)) | 0;
  return (h & 0x7fffffff) || 1;
}

export class Desk extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly telegram: Telegram;
  private pumping = false;
  private again = false;
  private readonly failures = new Map<string, number>();
  private readonly creating = new Set<string>();
  /** One gateway check per socket at a time, so the frames that wait on it are taken in the order they came. */
  private readonly rechecks = new Map<WebSocket, Promise<boolean>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.telegram = new Telegram(env.TELEGRAM_API_TOKEN ?? "", undefined, env.TELEGRAM_API);
    // A box's keepalive is answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    for (const statement of SCHEMA) this.sql.exec(statement);
    for (const [table, column, type] of ADDED_COLUMNS) {
      const has = this.sql.exec(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`, column).toArray().length > 0;
      if (!has) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  private get timezone(): string {
    return this.env.TIMEZONE ?? "UTC";
  }

  private get ownerChat(): number {
    return Number(this.env.OWNER_TELEGRAM_ID ?? 0);
  }

  /** One owner message. Idempotent on the update id. Persists before answering, so a turn Telegram saw acknowledged
   * is never lost; the doorbell and every Telegram call go off the acknowledgement's path, painting included. */
  async receive(inbound: Inbound): Promise<Ack> {
    const now = Date.now();
    const ack = (emoji: Ack["emoji"]): Ack => ({ chat: inbound.chat, message: inbound.message, emoji });
    if (this.sql.exec("SELECT 1 FROM updates WHERE id = ?", inbound.update).toArray().length) return ack("👀");
    this.sql.exec("INSERT INTO updates (id, at) VALUES (?, ?)", inbound.update, now);
    const project = this.projectAt(inbound.chat, inbound.topic);
    const s = said(inbound.text);
    if (s.kind === "command") {
      await this.command(project, s.command, inbound, now);
      await this.settleLater();
      return ack("👀");
    }
    if (!project) {
      this.note(inbound.chat, inbound.topic, "Send messages in a project's topic. /project list shows the projects.", inbound.message, now);
      await this.settleLater();
      return ack("👀");
    }
    const repliedTo = inbound.replyTo === null ? null : this.sessionOfMessage(inbound.chat, inbound.replyTo);
    const current = project.current === null ? null : this.session(project.current);
    const p = plan(project, repliedTo, current, crypto.randomUUID(), now);
    if (p.kind === "start") this.insertSession(p.session);
    const limited = this.limitedUntil(now) !== null;
    this.sql.exec(
      `UPDATE projects SET current = ?, last_activity_at = ?, rings = CASE WHEN rings >= ? THEN 0 ELSE rings END,
         told = CASE WHEN rings >= ? THEN NULL ELSE told END WHERE name = ?`,
      p.session.id,
      now,
      DOORBELL_TRIES,
      DOORBELL_TRIES,
      project.name,
    );
    this.sql.exec("UPDATE sessions SET last_turn_at = ? WHERE id = ?", now, p.session.id);
    const emoji = limited ? "⏳" : "👀";
    this.insertTurn({ id: `tg:${inbound.chat}:${inbound.update}`, session: p.session.id, project: project.name, text: inbound.text, message: inbound.message }, now, emoji);
    this.dispatch(p.session.id, now);
    await this.settleLater();
    return ack(emoji);
  }

  /** A box's WebSocket, after the Worker checked its bot token (`x-bot-token`) and named its Sprite (`x-sprite`). Any
   * of the owner's Sprites may connect: its first hello makes it a project. An older socket of the same Sprite is
   * closed (1000, "replaced"): one link per Sprite. */
  async fetch(request: Request): Promise<Response> {
    const client = request.headers.get("x-client-session");
    if (client) return this.clientSocket(request, client);
    const sprite = request.headers.get("x-sprite");
    const token = request.headers.get("x-bot-token");
    if (!sprite || !token) return new Response(null, { status: 403 });
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
    for (const old of this.ctx.getWebSockets(sprite)) hangUp(old, 1000, "replaced");
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [sprite]);
    pair[1].serializeAttachment({ sprite, token, checkedAt: Date.now() } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** A client device's socket, after the Worker found its session live. Every device of the owner holds one. */
  private clientSocket(request: Request, token: string): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [CLIENT_TAG]);
    pair[1].serializeAttachment({ client: true, token, checkedAt: Date.now() } satisfies ClientAttachment);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private async clientMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (!(await this.clientServed(ws, Date.now())) || typeof data !== "string") return;
    const frame = parseClientFrame(data);
    if (!frame) return;
    const now = Date.now();
    switch (frame.t) {
      case "hello":
        return this.catchUp(ws, frame.since);
      case "focus":
        ws.serializeAttachment({ ...(ws.deserializeAttachment() as ClientAttachment), focus: frame.bot } satisfies ClientAttachment);
        return;
      case "send":
        this.clientSend(ws, frame.bot, frame.clientId, frame.text, frame.attachments, now);
        break;
      case "stop":
        this.clientStop(frame.bot);
        break;
      case "fresh":
        this.clientFresh(frame.bot, now);
        break;
      case "make":
        await this.clientMake(ws, frame.clientId, frame.name, frame.job, now);
        break;
      case "retry":
        await this.clientRetry(frame.bot);
        break;
      case "delete":
        await this.clientDelete(frame.bot);
        break;
    }
    await this.settle();
  }

  /** A device's hello: the events after `since` when the log still holds them, else a snapshot. */
  private catchUp(ws: WebSocket, since: number | null): void {
    const oldest = num(this.sql.exec("SELECT MIN(seq) AS seq FROM events").toArray()[0]?.seq);
    const last = this.lastSeq();
    if (since !== null && since <= last && (since >= last || (oldest !== null && since >= oldest - 1))) {
      for (const r of this.sql.exec("SELECT seq, body FROM events WHERE seq > ? ORDER BY seq", since)) {
        send(ws, { t: "event", seq: Number(r.seq), ...json<EventBody>(r.body) });
      }
      send(ws, { t: "ready", seq: last });
      return;
    }
    const messages = this.sql
      .exec(
        `SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY bot ORDER BY id DESC) AS n FROM chat_messages) WHERE n <= ? ORDER BY id`,
        SNAPSHOT_MESSAGES,
      )
      .toArray()
      .map(toMessageView);
    const turns = this.sql
      .exec("SELECT * FROM turns WHERE state != 'finished' ORDER BY queued_at")
      .toArray()
      .map((r) => turnView(toTurn(r)));
    send(ws, { t: "snapshot", seq: last, bots: this.botViews(), messages, turns });
  }

  private lastSeq(): number {
    return num(this.sql.exec("SELECT MAX(seq) AS seq FROM events").toArray()[0]?.seq) ?? 0;
  }

  /** A bot's messages before `before` (a message id), newest last, for a device scrolling up. */
  history(bot: string, before: number | null, limit: number): MessageView[] {
    return this.sql
      .exec("SELECT * FROM chat_messages WHERE bot = ? AND id < ? ORDER BY id DESC LIMIT ?", bot, before ?? Number.MAX_SAFE_INTEGER, Math.min(Math.max(limit, 1), 100))
      .toArray()
      .map(toMessageView)
      .reverse();
  }

  /** The owner's message from a device, as `receive` takes one from Telegram: idempotent on its client id, stored before
   * the device hears `sent`, then dispatched. */
  private clientSend(ws: WebSocket, bot: string, clientId: string, text: string, attachments: AttachmentRef[], now: number): void {
    const known = this.sql.exec("SELECT * FROM chat_messages WHERE client_id = ?", clientId).toArray()[0];
    if (known) return send(ws, { t: "sent", clientId, message: toMessageView(known) });
    const project = this.project(bot);
    if (!project) return send(ws, { t: "refused", clientId, reason: `There is no bot named ${bot}.` });
    if (!text.trim() && attachments.length === 0) return send(ws, { t: "refused", clientId, reason: "The message is empty." });
    if (attachments.some((a) => !a.key.startsWith(`att/${project.name}/`))) {
      return send(ws, { t: "refused", clientId, reason: "An attachment belongs to another bot." });
    }
    const current = project.current === null ? null : this.session(project.current);
    const p = plan(project, null, current, crypto.randomUUID(), now);
    if (p.kind === "start") this.insertSession(p.session);
    this.sql.exec(
      `UPDATE projects SET current = ?, last_activity_at = ?, rings = CASE WHEN rings >= ? THEN 0 ELSE rings END,
         told = CASE WHEN rings >= ? THEN NULL ELSE told END WHERE name = ?`,
      p.session.id,
      now,
      DOORBELL_TRIES,
      DOORBELL_TRIES,
      project.name,
    );
    this.sql.exec("UPDATE sessions SET last_turn_at = ? WHERE id = ?", now, p.session.id);
    const turn = `c:${clientId}`;
    const message = this.post({ bot: project.name, session: p.session.id, role: "owner", text, turn, clientId, attachments }, now);
    send(ws, { t: "sent", clientId, message });
    this.insertTurn({ id: turn, session: p.session.id, project: project.name, text, message: null }, now, null);
    if (attachments.length) this.sql.exec("UPDATE turns SET attachments = ? WHERE id = ?", JSON.stringify(attachments), turn);
    this.turnChanged(turn);
    this.dispatch(p.session.id, now);
  }

  /** Stop the bot's running turn, as /stop does in its topic. */
  private clientStop(bot: string): void {
    const project = this.project(bot);
    if (!project?.current) return;
    const running = this.turnsOf(project.current).find((t) => busy([t]));
    const socket = this.socket(project.sprite);
    if (running && socket) this.send(socket, { t: "stop", session: running.session });
  }

  /** A new conversation: the next message starts a fresh session, after a divider every device draws. */
  private clientFresh(bot: string, now: number): void {
    const project = this.project(bot);
    if (!project || project.current === null) return;
    this.sql.exec("UPDATE projects SET current = NULL WHERE name = ?", project.name);
    this.post({ bot: project.name, role: "divider" }, now);
  }

  /** One line of a bot's chat, stored and announced to every device. */
  private post(m: Post, now: number): MessageView {
    const message: Omit<MessageView, "id"> = {
      bot: m.bot,
      role: m.role,
      text: m.text ?? "",
      turn: m.turn ?? null,
      outcome: m.outcome ?? null,
      clientId: m.clientId ?? null,
      attachments: m.attachments ?? [],
      card: m.card ?? null,
      at: now,
    };
    const id = this.sql
      .exec(
        "INSERT INTO chat_messages (bot, session, role, text, turn, outcome, client_id, attachments, card, card_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
        message.bot,
        m.session ?? null,
        message.role,
        message.text,
        message.turn,
        message.outcome === null ? null : JSON.stringify(message.outcome),
        message.clientId,
        JSON.stringify(message.attachments),
        message.card === null ? null : JSON.stringify(message.card),
        message.card?.id ?? null,
        now,
      )
      .one().id;
    const view = { id: Number(id), ...message };
    this.event(m.bot, { kind: "message", message: view }, now);
    return view;
  }

  private turnFrame(turn: string, session: Session, text: string): DeskFrame {
    const row = this.sql.exec("SELECT attachments FROM turns WHERE id = ?", turn).toArray()[0];
    const attachments = row?.attachments ? json<AttachmentRef[]>(row.attachments) : [];
    return { t: "turn", turn, session: { id: session.id, fresh: session.fresh }, text, ...(attachments.length ? { attachments } : {}) };
  }

  /** The bot a project Sprite's box speaks for, so the chat Worker serves it only that bot's attachments. */
  botOfSprite(sprite: string): string | null {
    return this.projectOfSprite(sprite)?.name ?? null;
  }

  hasBot(bot: string): boolean {
    return this.project(bot) !== null;
  }

  private turnChanged(id: string): void {
    const turn = this.turn(id);
    if (turn) this.event(turn.project, { kind: "turn", turn: turnView(turn) }, Date.now());
  }

  /** The bot's view after its link changed; `closing` is a socket on its way out, which no longer counts. */
  private botChanged(name: string, closing: WebSocket | null = null): void {
    const project = this.project(name);
    if (project) this.event(name, { kind: "bot", bot: botView(project, this.links(project.sprite).some((ws) => ws !== closing)) }, Date.now());
  }

  /** A new bot with its own Sprite: listed at once as making, then set up by the gateway; its box's hello makes it
   * ready. Idempotent on the device's client id, so a resent `make` makes one bot. */
  private async clientMake(ws: WebSocket, clientId: string, name: string, job: string, now: number): Promise<void> {
    const label = name.trim();
    if (!label) return send(ws, { t: "refused", clientId, reason: "A bot needs a name." });
    const known = this.sql.exec("SELECT * FROM projects WHERE made_by = ?", clientId).toArray()[0];
    if (known) return send(ws, { t: "made", clientId, bot: botView(toProject(known), false) });
    const id = botId(label, (id) => this.sql.exec("SELECT 1 FROM projects WHERE name = ? OR sprite = ?", id, `bot-${id}`).toArray().length > 0);
    if (id === null) return send(ws, { t: "refused", clientId, reason: "Too many bots have that name; pick another." });
    const sprite = `bot-${id}`;
    this.sql.exec(
      `INSERT INTO projects (name, sprite, chat, topic, url, created_at, repos, label, job, state, made_by)
         VALUES (?, ?, ?, NULL, ?, ?, '[]', ?, ?, 'making', ?)`,
      id,
      sprite,
      this.ownerChat,
      doorbellUrl(sprite, this.env.SPRITES_ORG ?? "") ?? "",
      now,
      label,
      job.trim(),
      clientId,
    );
    send(ws, { t: "made", clientId, bot: botView(this.project(id)!, false) });
    this.botChanged(id);
    await this.provision(id);
  }

  private async clientRetry(bot: string): Promise<void> {
    const project = this.project(bot);
    if (project?.state !== "failed") return;
    this.sql.exec("UPDATE projects SET state = 'making' WHERE name = ?", bot);
    this.botChanged(bot);
    await this.provision(bot);
  }

  /** The gateway forks the bot's Sprite; a failure leaves the bot failed, with why in its chat, for a retry. */
  private async provision(bot: string): Promise<void> {
    const project = this.project(bot)!;
    const answer = await this.env.GATEWAY.makeBot(project.sprite.slice("bot-".length), project.job ?? "").catch(
      (error: unknown) => ({ error: `The gateway did not answer: ${String(error)}` }),
    );
    if (!("error" in answer)) return;
    const failed = this.sql.exec("UPDATE projects SET state = 'failed' WHERE name = ? AND state = 'making' RETURNING name", bot).toArray().length > 0;
    if (!failed) return;
    this.post({ bot, role: "note", text: `Could not set up ${project.label ?? bot}: ${answer.error}` }, Date.now());
    this.botChanged(bot);
  }

  /** Deletes a bot made in the client: its Sprite and token through the gateway, then everything the Desk holds of it. */
  private async clientDelete(bot: string): Promise<void> {
    const project = this.project(bot);
    if (!project || project.job === null || project.state === "deleting") return;
    this.sql.exec("UPDATE projects SET state = 'deleting' WHERE name = ?", bot);
    this.botChanged(bot);
    const answer = await this.env.GATEWAY.deleteBot(project.sprite.slice("bot-".length)).catch(
      (error: unknown) => ({ error: `The gateway did not answer: ${String(error)}` }),
    );
    if ("error" in answer) {
      this.sql.exec("UPDATE projects SET state = ? WHERE name = ?", project.state, bot);
      this.post({ bot, role: "note", text: `Could not delete ${project.label ?? bot}: ${answer.error}` }, Date.now());
      this.botChanged(bot);
      return;
    }
    for (const ws of this.links(project.sprite)) hangUp(ws, 1000, "deleted");
    this.sql.exec("DELETE FROM messages WHERE session IN (SELECT id FROM sessions WHERE project = ?)", bot);
    for (const table of ["turns", "sessions", "schedules"]) this.sql.exec(`DELETE FROM ${table} WHERE project = ?`, bot);
    this.sql.exec("DELETE FROM chat_messages WHERE bot = ?", bot);
    this.sql.exec("DELETE FROM events WHERE bot = ?", bot);
    this.sql.exec("DELETE FROM projects WHERE name = ?", bot);
    this.event(bot, { kind: "gone", id: bot }, Date.now());
  }

  /** A durable change, appended to the log every device catches up from, and sent to every device linked now. */
  private event(bot: string, body: EventBody, now: number): void {
    const seq = Number(this.sql.exec("INSERT INTO events (bot, body, at) VALUES (?, ?, ?) RETURNING seq", bot, JSON.stringify(body), now).one().seq);
    this.toClients({ t: "event", seq, ...body });
  }

  private toClients(frame: ServerFrame): void {
    for (const ws of this.ctx.getWebSockets(CLIENT_TAG)) if (ws.readyState === WebSocket.OPEN) send(ws, frame);
  }

  private botViews(): BotView[] {
    return this.projects().map((p) => botView(p, this.socket(p.sprite) !== null));
  }

  /** Whether a client socket's session is still live, asked of the gateway again once TOKEN_RECHECK_MS has passed. */
  private async clientServed(ws: WebSocket, now: number): Promise<boolean> {
    const a = ws.deserializeAttachment() as ClientAttachment;
    if (now - a.checkedAt < TOKEN_RECHECK_MS) return true;
    let live: boolean;
    try {
      live = (await this.env.GATEWAY.clientSession(a.token)) !== null;
    } catch {
      hangUp(ws, 1011, "cannot check the session");
      return false;
    }
    if (!live) {
      hangUp(ws, 1008, "signed out");
      return false;
    }
    ws.serializeAttachment({ ...a, checkedAt: now } satisfies ClientAttachment);
    return true;
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if ((ws.deserializeAttachment() as Partial<ClientAttachment>).client) return this.clientMessage(ws, data);
    if (!(await this.serving(ws, Date.now())) || typeof data !== "string") return;
    const frame = parseBoxFrame(data);
    if (!frame) return;
    this.apply(attachment(ws).sprite, ws, frame, Date.now());
    await this.settle();
  }

  /** Whether the box on `ws` is still served: only while its bot token names its Sprite, asked of the gateway again
   * once TOKEN_RECHECK_MS has passed. A socket that is not is closed. */
  private serving(ws: WebSocket, now: number): Promise<boolean> | boolean {
    const a = attachment(ws);
    if (now - a.checkedAt < TOKEN_RECHECK_MS) return true;
    let check = this.rechecks.get(ws);
    if (!check) {
      check = this.recheck(ws, a, now).finally(() => this.rechecks.delete(ws));
      this.rechecks.set(ws, check);
    }
    return check;
  }

  private async recheck(ws: WebSocket, a: Attachment, now: number): Promise<boolean> {
    let sprite: string | null;
    try {
      sprite = await this.env.GATEWAY.machineToken(a.token);
    } catch (error) {
      console.log(JSON.stringify({ event: "chat.token_check_failed", sprite: a.sprite, message: (error as Error).message }));
      hangUp(ws, 1011, "cannot check the bot token");
      return false;
    }
    if (sprite !== a.sprite) {
      hangUp(ws, 1008, "bot token revoked");
      return false;
    }
    ws.serializeAttachment({ ...a, checkedAt: now } satisfies Attachment);
    return true;
  }

  /** Nothing to store: whether a Sprite is connected is read from ctx.getWebSockets(sprite). Turns it held stay as
   * they are; `sent` ones go again on its next hello, accepted ones come back finished from its journal. Only the close
   * handshake is answered, so the box's socket ends at once instead of waiting out its close timeout. */
  async webSocketClose(ws: WebSocket): Promise<void> {
    hangUp(ws, 1000, "bye");
    const a = ws.deserializeAttachment() as Partial<Attachment & ClientAttachment> | null;
    if (!a?.client && a?.sprite) {
      const project = this.projectOfSprite(a.sprite);
      if (project) this.botChanged(project.name, ws);
    }
  }

  /** From the gateway, through ChatRpc (phase 2 only). */
  async notice(notice: Notice): Promise<void> {
    if (PHASE !== 2) return;
    const now = Date.now();
    if (notice.kind === "decided") this.decided(notice, now);
    else this.card(notice, now);
    await this.settle();
  }

  /** From the land relay, through ChatRpc, in both phases: `repos` have work. Each project holding one has it marked due
   * and delivered: at once to a linked box, else by its doorbell, or on its next hello. Marking twice is harmless. */
  async landWork(repos: string[]): Promise<void> {
    const now = Date.now();
    const wanted = new Set(repos.map((r) => r.toLowerCase()));
    for (const project of this.projects()) {
      const row = this.projectRow(project.name)!;
      if (!json<string[]>(row.repos).some((r) => wanted.has(r))) continue;
      this.sql.exec("UPDATE projects SET land_due = COALESCE(land_due, ?) WHERE name = ?", now, project.name);
      this.deliverLand(project, now);
    }
    await this.settle();
  }

  /** The project's due land work, sent to its linked box, or its doorbell rung. Nothing while the usage limit holds:
   * the limit's end delivers it. */
  private deliverLand(project: Project, now: number): void {
    if (num(this.projectRow(project.name)!.land_due) === null) return;
    const socket = this.socket(project.sprite);
    const r = reach(socket !== null, num(this.projectRow(project.name)!.rang_at), this.limitedUntil(now), now);
    if (r.kind === "send") {
      this.send(socket!, { t: "land" });
      this.sql.exec("UPDATE projects SET land_due = NULL WHERE name = ?", project.name);
    } else if (r.kind === "ring" && r.ringAgain) {
      this.sql.exec("UPDATE projects SET rang_at = ?, rings = rings + 1 WHERE name = ?", now, project.name);
      this.ctx.waitUntil(this.ring(project, null));
    }
  }

  /** Every due time is derived from rows, so a lost alarm is recovered by the next one set. Schedules and topics are
   * phase 2's: phase 1 has no Telegram. */
  async alarm(): Promise<void> {
    const now = Date.now();
    await Promise.all(this.links().map((ws) => this.serving(ws, now)));
    const until = this.setting("limited_until");
    if (until !== null && Number(until) <= now) {
      this.sql.exec("DELETE FROM settings WHERE key IN ('limited_until', 'limit_told')");
      // A hello during the limit delivered nothing, so each connected box gets now what its hello would have.
      for (const project of this.projects()) {
        const socket = this.socket(project.sprite);
        if (socket) this.deliver(project.name, socket);
      }
      const waiting = this.sql.exec("SELECT session FROM turns WHERE state = 'queued' GROUP BY session ORDER BY MIN(queued_at), MIN(rowid)").toArray();
      for (const r of waiting) this.dispatch(String(r.session), now);
    }
    for (const project of this.projects()) {
      const row = this.projectRow(project.name)!;
      if (this.socket(project.sprite) === null && this.waiting(project.name) && reachable(project)) {
        const rangAt = num(row.rang_at);
        if (rangAt === null || now - rangAt >= RING_AGAIN_MS) {
          if (Number(row.rings) < DOORBELL_TRIES) {
            const oldest = this.sql.exec("SELECT session FROM turns WHERE project = ? AND state = 'queued' ORDER BY queued_at, rowid LIMIT 1", project.name).toArray()[0];
            this.sql.exec("UPDATE projects SET rang_at = ?, rings = rings + 1 WHERE name = ?", now, project.name);
            this.ctx.waitUntil(this.ring(project, oldest ? this.sessionRef(String(oldest.session)) : null));
          } else if (row.told !== "unreachable") {
            this.sql.exec("UPDATE projects SET told = 'unreachable' WHERE name = ?", project.name);
            this.post({ bot: project.name, role: "note", text: `Could not reach ${project.name}. Its message waits; send another to try again.` }, now);
            if (project.topic !== null) this.note(project.chat, project.topic, waitingLine(project, "unreachable", null, this.timezone), null, now);
          }
        }
      }
    }
    for (const schedule of PHASE === 2 ? this.schedules() : []) {
      const fire = dueFire(schedule, this.timezone, now);
      if (fire !== null) this.fire(schedule, fire, now);
    }
    this.sql.exec("DELETE FROM updates WHERE at < ?", now - UPDATE_TTL_MS);
    this.sql.exec("DELETE FROM land_events WHERE at < ?", now - LAND_EVENT_TTL_MS);
    this.sql.exec("DELETE FROM events WHERE at < ?", now - EVENT_TTL_MS);
    if (PHASE === 2) this.ctx.waitUntil(this.openTopics());
    await this.settle();
  }

  /** Send the session's oldest queued turn, if nothing of it is on the wire: one turn per session in flight, so the
   * box maps each Claude Code `result` to exactly one turn. Sessions are independent: any number of a project run at
   * once on its Sprite. */
  private dispatch(sessionId: SessionId, now: number): void {
    const session = this.session(sessionId);
    if (!session) return;
    const project = this.project(session.project);
    if (!project) return;
    const turns = this.turnsOf(sessionId);
    if (busy(turns)) return;
    const next = turns.find((t) => t.state === "queued");
    if (!next) return;
    const socket = this.socket(project.sprite);
    const row = this.projectRow(project.name)!;
    const r = reach(socket !== null, num(row.rang_at), this.limitedUntil(now), now);
    if (r.kind === "send") {
      this.send(socket!, this.turnFrame(next.id, session, next.text));
      this.setState(next.id, "sent");
    } else if (r.kind === "ring") {
      if (!r.ringAgain || !reachable(project)) return;
      this.sql.exec("UPDATE projects SET rang_at = ?, rings = rings + 1 WHERE name = ?", now, project.name);
      this.ctx.waitUntil(this.ring(project, { id: session.id, fresh: session.fresh }));
      if (project.topic !== null) this.ctx.waitUntil(this.telegram.typing(project.chat, project.topic));
    } else if (this.setting("limit_told") === null) {
      this.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('limit_told', '1')");
      if (project.topic !== null) this.note(project.chat, project.topic, waitingLine(project, "limited", r.until, this.timezone), next.message, now);
    }
  }

  /** One frame from `sprite`. Durable frames are acked back by seq once they are stored. */
  private apply(sprite: string, ws: WebSocket, frame: BoxFrame, now: number): void {
    if (frame.t === "hello") return this.hello(sprite, ws, frame, now);
    if (frame.t === "leaving") {
      const project = this.projectOfSprite(sprite);
      if (project) this.botChanged(project.name, ws);
      return;
    }
    if (frame.t === "landed") return this.landed(sprite, ws, frame, now);
    const project = this.projectOfSprite(sprite);
    const turn = this.turn(frame.turn);
    if (frame.t === "progress") {
      if (project && turn && turn.project === project.name && turn.state === "started") {
        const steps = keepSteps(turn.steps, frame.steps);
        this.sql.exec("UPDATE turns SET steps = ? WHERE id = ?", JSON.stringify(steps), turn.id);
        this.toClients({ t: "step", turn: turn.id, bot: project.name, steps: [...steps] });
      }
      return;
    }
    if (frame.t === "delta") {
      if (project && turn && turn.project === project.name && turn.state === "started") this.toClients({ t: "delta", turn: turn.id, bot: project.name, text: frame.text });
      return;
    }
    if (project && turn && turn.project === project.name) this.advanceTurn(turn, frame, now);
    this.send(ws, { t: "ack", seq: frame.seq });
    if (project && turn && frame.t === "finished") this.dispatch(turn.session, now);
  }

  private advanceTurn(turn: Turn, frame: TurnFrame, now: number): void {
    const next = advance(turn, frame);
    if (next === turn) return;
    this.sql.exec(
      "UPDATE turns SET state = ?, outcome = ?, reply = ?, usage = ?, started_at = ?, finished_at = ? WHERE id = ?",
      next.state,
      next.outcome === null ? null : JSON.stringify(next.outcome),
      next.reply,
      next.usage === null ? null : JSON.stringify(next.usage),
      next.startedAt,
      next.finishedAt,
      next.id,
    );
    this.sql.exec("UPDATE sessions SET fresh = 0 WHERE id = ?", turn.session);
    this.turnChanged(turn.id);
    if (next.state !== "finished") return;
    this.post({ bot: turn.project, session: turn.session, role: "bot", text: next.reply ?? "", turn: turn.id, outcome: next.outcome }, now);
    this.notify(turn.project, finishedLine(next.reply ?? "", next.outcome!));
    this.sql.exec("UPDATE projects SET last_activity_at = ? WHERE name = ?", now, turn.project);
    const until = limitedUntil(next.outcome!, frame.t === "finished" ? Math.min(frame.at, now) : now);
    if (until !== null) this.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('limited_until', ?)", String(until));
  }

  /** One land runner event: a note in the project's topic (the chat itself, named, while the topic is not open yet),
   * once per event id however often the frame comes. */
  private landed(sprite: string, ws: WebSocket, frame: Extract<BoxFrame, { t: "landed" }>, now: number): void {
    const project = this.projectOfSprite(sprite);
    const fresh = this.sql.exec("INSERT OR IGNORE INTO land_events (id, at) VALUES (?, ?)", `${sprite}:${frame.id}`, now).rowsWritten > 0;
    if (project && fresh && PHASE === 2) {
      const html = project.topic === null ? `<b>${escape(project.name)}</b>: ${escape(frame.text)}` : escape(frame.text);
      this.note(project.chat, project.topic ?? 0, html, null, now);
    }
    this.send(ws, { t: "ack", seq: frame.seq });
  }

  /** A box's first frame. A Sprite the Desk has not seen becomes a project, and its topic is opened off this path;
   * a known one has its URL refreshed and its doorbell count reset. Then the box gets every turn waiting for it. */
  private hello(sprite: string, ws: WebSocket, frame: Extract<BoxFrame, { t: "hello" }>, now: number): void {
    const byName = this.project(frame.project);
    const bySprite = this.projectOfSprite(sprite);
    if (frame.v !== WIRE_VERSION || frame.sprite !== sprite || (byName && byName.sprite !== sprite) || (bySprite && bySprite.name !== frame.project)) {
      ws.close(1008, "this Sprite cannot speak for that project");
      return;
    }
    const org = this.env.SPRITES_ORG ?? "";
    if (org === "") {
      console.log(JSON.stringify({ event: "chat.sprites_org_missing", message: "SPRITES_ORG is not set, so no hello is accepted" }));
      ws.close(1008, "chat has no SPRITES_ORG");
      return;
    }
    const url = doorbellUrl(sprite, org);
    if (url === null || !isOrigin(frame.url, url)) {
      ws.close(1008, "that URL is not this Sprite's");
      return;
    }
    const repos = JSON.stringify(frame.repos);
    if (byName) {
      this.sql.exec("UPDATE projects SET url = ?, repos = ?, rings = 0, rang_at = NULL, told = NULL WHERE name = ?", url, repos, frame.project);
      if (byName.state === "making" || byName.state === "failed") {
        this.sql.exec("UPDATE projects SET state = 'ready' WHERE name = ?", frame.project);
        this.post({ bot: frame.project, role: "note", text: `${byName.label ?? frame.project} is ready.` }, now);
      }
    } else {
      this.sql.exec(
        "INSERT INTO projects (name, sprite, chat, topic, url, created_at, repos) VALUES (?, ?, ?, NULL, ?, ?, ?)",
        frame.project,
        sprite,
        this.ownerChat,
        url,
        now,
        repos,
      );
      if (PHASE === 2) this.ctx.waitUntil(this.openTopics());
    }
    this.send(ws, { t: "welcome", limitedUntil: this.limitedUntil(now) });
    this.botChanged(frame.project);
    if (this.limitedUntil(now) === null) this.deliver(frame.project, ws);
  }

  /** Every turn of the project waiting for its box (resendOnHello), sent over `ws`, then its due land work. */
  private deliver(project: string, ws: WebSocket): void {
    const p = this.project(project);
    if (p) this.deliverLand(p, Date.now());
    const open = this.sql.exec("SELECT * FROM turns WHERE project = ? AND state != 'finished' ORDER BY queued_at, rowid", project).toArray().map(toTurn);
    for (const t of resendOnHello(open)) {
      const session = this.session(t.session)!;
      this.send(ws, this.turnFrame(t.id, session, t.text));
      this.setState(t.id, "sent");
    }
  }

  private async command(project: Project | null, command: Command, inbound: Inbound, now: number): Promise<void> {
    const reply = (html: string) => this.note(inbound.chat, inbound.topic, html, inbound.message, now);
    const inTopic = "Send this in a project's topic.";
    switch (command.kind) {
      case "new":
        if (!project) reply(inTopic);
        else {
          this.sql.exec("UPDATE projects SET current = NULL WHERE name = ?", project.name);
          reply("The next message starts a new session.");
        }
        break;
      case "stop": {
        const running = project?.current ? this.turnsOf(project.current).find((t) => busy([t])) : undefined;
        const socket = project ? this.socket(project.sprite) : null;
        if (socket) this.send(socket, { t: "land-stop" });
        if (!project) reply(inTopic);
        else if (!running) reply(socket ? "No turn is running here; any land fix running is asked to stop." : "Nothing is running here.");
        else if (!socket) reply(`${escape(project.name)}'s Sprite is not connected; its box finishes the turn when it reconnects.`);
        else {
          this.send(socket, { t: "stop", session: running.session });
          reply(`Stopping session ${shortId(running.session)}.`);
        }
        break;
      }
      case "status": {
        const session = project?.current ? this.session(project.current) : null;
        const running = session ? (this.turnsOf(session.id).find((t) => busy([t])) ?? null) : null;
        reply(statusReport(this.projectStates(), session, running, this.timezone, now));
        break;
      }
      case "usage": {
        const range = { since: startOfDay(now, this.timezone), until: now + 1 };
        try {
          const [usage, spending] = await Promise.all([this.env.TELEMETRY.usage({ ...range, session: null }), this.env.GATEWAY.spending(range)]);
          reply(usageReport(usage, spending));
        } catch (error) {
          console.log(JSON.stringify({ event: "chat.usage_failed", message: (error as Error).message }));
          reply("Usage is unavailable right now.");
        }
        break;
      }
      case "project":
        reply(projectList(this.projectStates(), this.timezone));
        break;
      case "help":
        reply(escape(command.text));
        break;
      case "cron":
        this.cron(project, command.command, reply, now);
        break;
    }
  }

  private cron(project: Project | null, command: Extract<Command, { kind: "cron" }>["command"], reply: (html: string) => void, now: number): void {
    if (command.kind === "list") {
      reply(scheduleList(this.schedules().map((schedule) => ({ schedule, next: nextFire(schedule.cron, this.timezone, now) })), this.timezone));
      return;
    }
    if (command.kind === "remove") {
      const removed = this.sql.exec("DELETE FROM schedules WHERE id = ? RETURNING id", command.id).toArray().length;
      reply(removed ? `Schedule <code>${escape(command.id)}</code> removed.` : `No schedule <code>${escape(command.id)}</code>.`);
      return;
    }
    if (!project) return reply("Send /cron add in the topic of the project it runs in.");
    const problem = cronProblem(command.cron);
    if (problem) return reply(`That cron does not parse: ${escape(problem)}.`);
    const next = nextFire(command.cron, this.timezone, now);
    if (!Number.isFinite(next)) return reply("That cron never fires.");
    const id = crypto.randomUUID().slice(0, 6);
    this.sql.exec("INSERT INTO schedules (id, cron, text, project, last_fired_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)", id, command.cron, command.text, project.name, now);
    reply(`⏰ Schedule <code>${id}</code>: ${escape(command.cron)} in ${escape(project.name)}, a new session each time. Next: ${clock(next, this.timezone)}.`);
  }

  /** A schedule's fire: a turn in a new session of its project, added once however often the alarm runs. It does not
   * become the topic's current session, so the owner's own conversation there carries on; a reply to the run's message
   * continues the run's session. */
  private fire(schedule: Schedule, fireAt: number, now: number): void {
    this.sql.exec("UPDATE schedules SET last_fired_at = ? WHERE id = ?", fireAt, schedule.id);
    const id = fireTurnId(schedule, fireAt);
    if (this.turn(id) || !this.project(schedule.project)) return;
    const session: Session = { id: crypto.randomUUID(), project: schedule.project, createdAt: now, lastTurnAt: now, fresh: true };
    this.insertSession(session);
    this.insertTurn({ id, session: session.id, project: schedule.project, text: schedule.text, message: null }, now, null);
    this.sql.exec("UPDATE projects SET last_activity_at = ? WHERE name = ?", now, schedule.project);
    this.dispatch(session.id, now);
  }

  /** An approval to give: a card in the topic of the session that asked, or of the Sprite that asked, or the private
   * chat's general topic. Idempotent on the ticket or grant id. */
  private card(notice: Extract<Notice, { kind: "ticket" | "grant" }>, now: number): void {
    const id = notice.kind === "ticket" ? notice.ticket : notice.grant;
    if (this.sql.exec("SELECT 1 FROM cards WHERE id = ?", id).toArray().length) return;
    const session = notice.session ? this.session(notice.session) : null;
    const project = session ? this.project(session.project) : this.projectOfSprite(notice.machine);
    const { html, button } = approvalCard(notice);
    if (project) {
      const card = clientCard(notice);
      this.post({ bot: project.name, session: session?.id ?? null, role: "card", card }, now);
      this.notify(project.name, `Needs your OK: ${card.detail.split("\n")[0]}`);
    }
    this.sql.exec(
      "INSERT INTO cards (id, chat, topic, session, original, html, button, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      project?.chat ?? this.ownerChat,
      project?.topic ?? 0,
      session?.id ?? null,
      html,
      html,
      JSON.stringify(button),
      now,
    );
  }

  /** The card's message shows how it ended, on every device. */
  private settleCard(id: string, state: CardView["state"], outcome: string, now: number): string | null {
    const row = this.sql.exec("SELECT * FROM chat_messages WHERE card_id = ?", id).toArray()[0];
    if (!row || json<CardView>(row.card).state !== "open") return null;
    const card: CardView = { ...json<CardView>(row.card), state, outcome };
    this.sql.exec("UPDATE chat_messages SET card = ? WHERE id = ?", JSON.stringify(card), row.id);
    this.event(String(row.bot), { kind: "message", message: toMessageView({ ...row, card: JSON.stringify(card) }) }, now);
    return String(row.bot);
  }

  /** A device's push subscription, kept until its push service says it is gone. */
  subscribe(sub: PushSubscription, device: string): void {
    this.sql.exec(
      "INSERT INTO push_subs (endpoint, p256dh, auth, device, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, device = excluded.device",
      sub.endpoint,
      sub.p256dh,
      sub.auth,
      device,
      Date.now(),
    );
  }

  unsubscribe(endpoint: string): void {
    this.sql.exec("DELETE FROM push_subs WHERE endpoint = ?", endpoint);
  }

  /** Push `line` about `bot` to every subscribed device, unless a device has that bot in front of the owner now. */
  private notify(bot: string, line: string): void {
    const vapid = this.vapid();
    if (!vapid) return;
    const watching = this.ctx.getWebSockets(CLIENT_TAG).some((ws) => (ws.deserializeAttachment() as ClientAttachment).focus === bot);
    if (watching) return;
    const project = this.project(bot);
    const message = { bot, title: project?.label ?? bot, body: cut(line.replace(/\s+/g, " ").trim(), 160), url: `/bots/${encodeURIComponent(bot)}` };
    for (const r of this.sql.exec("SELECT * FROM push_subs").toArray()) {
      const sub = { endpoint: String(r.endpoint), p256dh: String(r.p256dh), auth: String(r.auth) };
      this.ctx.waitUntil(
        sendPush(sub, message, vapid)
          .then((status) => {
            if (status === 404 || status === 410) this.unsubscribe(sub.endpoint);
            else if (status >= 300) console.log(JSON.stringify({ "event.name": "chat.push_refused", status, device: r.device }));
          })
          .catch((error: Error) => console.log(JSON.stringify({ "event.name": "chat.push_failed", message: error.message }))),
      );
    }
  }

  private vapid(): Vapid | null {
    const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey, APP_ORIGIN: subject } = this.env;
    return publicKey && privateKey && subject ? { publicKey, privateKey, subject } : null;
  }

  /** From the land relay: a pull request of a repository a bot's box holds is held for the owner's review, or that
   * review is over. A held one opens a card in that bot's chat once; merged, closed, or parked closes it. */
  async landReview(reviews: LandReview[]): Promise<void> {
    const now = Date.now();
    for (const r of reviews) {
      const id = `review:${r.repo.toLowerCase()}#${r.number}`;
      if (r.state !== "held") {
        const bot = this.settleCard(id, "closed", { merged: "Merged", closed: "Closed", parked: "Parked: it needs you" }[r.state], now);
        if (bot && r.state !== "closed") this.notify(bot, `${r.repo}#${r.number} ${r.state === "merged" ? "merged" : "is parked and needs you"}`);
        continue;
      }
      const links = [...(r.preview ? [{ label: "Preview", url: r.preview }] : []), { label: "Pull request", url: r.url }];
      const shown = this.sql.exec("SELECT * FROM chat_messages WHERE card_id = ?", id).toArray()[0];
      if (shown) {
        const card = json<CardView>(shown.card);
        if (card.state !== "open" || JSON.stringify(card.links) === JSON.stringify(links)) continue;
        const updated = JSON.stringify({ ...card, links });
        this.sql.exec("UPDATE chat_messages SET card = ? WHERE id = ?", updated, shown.id);
        this.event(String(shown.bot), { kind: "message", message: toMessageView({ ...shown, card: updated }) }, now);
        continue;
      }
      const project = this.sql
        .exec("SELECT * FROM projects")
        .toArray()
        .find((p) => json<string[]>(p.repos).includes(r.repo.toLowerCase()));
      if (!project) continue;
      const card: CardView = { id, kind: "review", title: `Review ${r.repo}#${r.number}`, detail: r.title, state: "open", outcome: null, links };
      this.post({ bot: String(project.name), role: "card", card }, now);
      this.notify(String(project.name), `Review ${r.repo}#${r.number}: ${r.title}`);
    }
  }

  /** A decision: the card shows it, its button goes, and a session that asked and then went idle gets a turn saying
   * so. Why a turn: a session that asked for approval and ended its turn would otherwise wait for the owner to say "go
   * on"; the decision itself is that message. A session still working (blocked in tools' resume) is left alone: it
   * sees the decision there. */
  private decided(notice: Extract<Notice, { kind: "decided" }>, now: number): void {
    const row = this.sql.exec("SELECT * FROM cards WHERE id = ?", notice.id).toArray()[0];
    if (!row) return;
    this.sql.exec("UPDATE cards SET html = ?, button = NULL, settled = 0 WHERE id = ?", decidedCard(notice, String(row.original)), notice.id);
    const [state, outcome] = DECIDED_CARD[notice.status];
    this.settleCard(notice.id, state, outcome, now);
    const session = row.session === null ? null : this.session(String(row.session));
    if (!session || notice.status === "ended" || busy(this.turnsOf(session.id))) return;
    const id = `notice:${notice.id}`;
    if (this.turn(id)) return;
    this.insertTurn({ id, session: session.id, project: session.project, text: decisionPrompt(notice), message: null }, now, null);
    this.dispatch(session.id, now);
  }

  /** POST the project's doorbell with `{ warm: SessionRef | null }`, authenticated with SPRITES_TOKEN (the URL is
   * private to the Fly organization). Any request wakes the Sprite; `warm` names the session the waiting turn is for,
   * so the box starts its Claude Code process while it dials, instead of after the turn arrives. A hint, not work: the
   * turn itself still comes over the link. */
  private async ring(project: Project, warm: SessionRef | null): Promise<void> {
    const url = doorbellUrl(project.sprite, this.env.SPRITES_ORG ?? "");
    if (url === null) {
      console.log(JSON.stringify({ event: "chat.doorbell_refused_url", project: project.name }));
      return;
    }
    try {
      const response = await fetch(`${url}/doorbell`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.env.SPRITES_TOKEN ?? ""}`, "content-type": "application/json" },
        body: JSON.stringify({ warm }),
        signal: AbortSignal.timeout(DOORBELL_TIMEOUT_MS),
      });
      if (response.status !== 202) console.log(JSON.stringify({ event: "chat.doorbell_refused", project: project.name, status: response.status }));
    } catch (error) {
      console.log(JSON.stringify({ event: "chat.doorbell_failed", project: project.name, message: (error as Error).message }));
    }
  }

  /** Projects whose topic is not open yet get one (createForumTopic takes seconds, so never on a message's path),
   * and a first line in it. A failure is retried by the alarm. */
  private async openTopics(): Promise<void> {
    for (const project of this.projects()) {
      if (project.topic !== null || project.job !== null || this.creating.has(project.name)) continue;
      this.creating.add(project.name);
      try {
        const answer = await this.telegram.createTopic(this.ownerChat, project.name);
        if (!answer.ok) {
          console.log(JSON.stringify({ event: "chat.topic_failed", project: project.name, message: answer.description }));
          continue;
        }
        // A project a phase 1 box made has no owner chat yet.
        this.sql.exec("UPDATE projects SET chat = ?, topic = ? WHERE name = ?", this.ownerChat, answer.result, project.name);
        this.note(this.ownerChat, answer.result, `🟢 ${escape(project.name)} is connected. Messages here run on its Sprite.`, null, Date.now());
      } finally {
        this.creating.delete(project.name);
      }
    }
    await this.settle();
  }

  /** After any change: paint what can be painted now, then set the alarm to the next thing due. */
  private async settle(): Promise<void> {
    await this.paint();
    await this.reschedule();
  }

  /** `settle` without waiting for the paint; the alarm is set first, so a paint cut short is resumed. */
  private async settleLater(): Promise<void> {
    this.ctx.waitUntil(this.settle());
    await this.reschedule();
  }

  /** Bring the chat to what the rows say, one call at a time from one budget per chat. Every topic shares one private
   * chat, and Telegram allows about one message a second per chat, so all turns, cards, and notes draw from one budget
   * (`budget.next_at`), in PRIORITY order: final replies and command answers, then approval cards, then the status of
   * turns that just started, then progress (coalesced to its latest view, at most every REPAINT_MS), and the streaming
   * draft last. A call that would overdraw the budget waits for the alarm. The only code that talks to Telegram about
   * a turn. */
  private async paint(): Promise<void> {
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.again = false;
        while (await this.paintOne()) {
          // each pass re-derives the jobs from the rows the last call changed
        }
      } while (this.again);
    } finally {
      this.pumping = false;
    }
  }

  private async paintOne(): Promise<boolean> {
    const now = Date.now();
    const job = this.jobs(now)
      .filter((j) => j.eligibleAt <= now)
      .sort((a, b) => a.priority - b.priority || a.at - b.at)[0];
    if (!job || this.budgetAt(job.chat) > now) return false;
    const answer = await job.run();
    const after = Date.now();
    if (answer.ok) {
      this.failures.delete(job.key);
      job.done(answer.result, after);
      this.setBudget(job.chat, after + job.gap);
      return true;
    }
    console.log(JSON.stringify({ event: "chat.telegram_failed", job: job.key, message: answer.description, retryAfterS: answer.retryAfterS }));
    if (answer.retryAfterS !== null) {
      this.setBudget(job.chat, after + answer.retryAfterS * 1000);
      return false;
    }
    const failures = (this.failures.get(job.key) ?? 0) + (answer.permanent ? 1 : 0);
    this.failures.set(job.key, failures);
    if (failures >= GIVE_UP_AFTER) {
      this.failures.delete(job.key);
      job.abandon(after);
    }
    this.setBudget(job.chat, after + FAILED_GAP_MS);
    return false;
  }

  /** Every call the rows want made, each with its priority and when it may go. */
  private jobs(now: number): Job[] {
    const jobs: Job[] = [];
    for (const r of this.sql.exec("SELECT * FROM notes WHERE settled = 0")) {
      const note: Note = { id: Number(r.id), chat: Number(r.chat), topic: Number(r.topic), html: String(r.html), replyTo: num(r.reply_to), createdAt: Number(r.created_at) };
      jobs.push({
        key: `note:${note.id}`,
        chat: note.chat,
        priority: PRIORITY.final,
        at: note.createdAt,
        eligibleAt: now,
        gap: MESSAGE_GAP_MS,
        run: () => this.telegram.send(note.chat, note.topic, note.html, { replyTo: note.replyTo ?? undefined }),
        done: (id) => this.sql.exec("UPDATE notes SET message_id = ?, settled = 1 WHERE id = ?", id as number, note.id),
        abandon: () => this.sql.exec("UPDATE notes SET settled = 1 WHERE id = ?", note.id),
      });
    }
    for (const r of this.sql.exec("SELECT * FROM cards WHERE settled = 0")) {
      const job = this.cardJob(toCard(r));
      if (job) jobs.push(job);
    }
    for (const r of this.sql.exec("SELECT * FROM turns WHERE settled = 0 AND state IN ('started', 'finished')")) {
      const job = this.turnJob(toTurn(r), num(r.painted_at), now);
      if (job) jobs.push(job);
    }
    return jobs;
  }

  private cardJob(card: Card): Job | null {
    const base = { key: `card:${card.id}`, chat: card.chat, priority: PRIORITY.card, at: card.createdAt, eligibleAt: 0, gap: MESSAGE_GAP_MS };
    const buttons = card.button ? [card.button] : [];
    const close = () => this.sql.exec("UPDATE cards SET settled = 1 WHERE id = ?", card.id);
    if (card.message === null) {
      return {
        ...base,
        run: () => this.telegram.send(card.chat, card.topic, card.html, { buttons }),
        done: (id) => {
          this.sql.exec("UPDATE cards SET message_id = ?, shown_html = ?, shown_button = ? WHERE id = ?", id as number, card.html, card.button ? 1 : 0, card.id);
          if (card.session) this.remember(card.chat, id as number, card.session);
        },
        abandon: close,
      };
    }
    const shown = () => this.sql.exec("UPDATE cards SET shown_html = ?, shown_button = ? WHERE id = ?", card.html, card.button ? 1 : 0, card.id);
    if (card.html === card.shownHtml && (card.button !== null) === card.shownButton) {
      close();
      return null;
    }
    return { ...base, run: () => this.telegram.edit(card.chat, card.message!, card.html, buttons), done: shown, abandon: shown };
  }

  private turnJob(turn: Turn, paintedAt: number | null, now: number): Job | null {
    if (turn.id.startsWith("c:")) {
      if (turn.state === "finished") this.sql.exec("UPDATE turns SET settled = 1 WHERE id = ?", turn.id);
      return null;
    }
    const project = this.project(turn.project);
    const session = this.session(turn.session);
    if (!project || project.topic === null || !session) return null;
    const topic = project.topic;
    const steps = paintSteps(view(turn, session, this.timezone), turn.shown);
    if (steps.length === 0) {
      if (turn.state === "finished") this.sql.exec("UPDATE turns SET settled = 1 WHERE id = ?", turn.id);
      return null;
    }
    const finished = turn.state === "finished";
    const progressAt = paintedAt === null ? now : paintedAt + REPAINT_MS;
    const options = steps.map((step) => {
      const priority = finished ? PRIORITY.final : step.act === "post" ? PRIORITY.started : step.act === "edit" ? PRIORITY.progress : step.act === "draft" ? PRIORITY.draft : PRIORITY.started;
      return { step, priority, eligibleAt: !finished && step.act === "edit" ? progressAt : now };
    });
    const pick = options.find((o) => o.eligibleAt <= now) ?? options[0]!;
    const step = pick.step;
    const show = (result: unknown, at: number) => {
      const posted = step.act === "post" ? (result as number) : null;
      const shown = painted(turn.shown, step, posted);
      const pageZero = (step.act === "post" || step.act === "edit") && step.page === 0;
      this.sql.exec("UPDATE turns SET shown = ?, painted_at = ? WHERE id = ?", JSON.stringify(shown), pageZero ? at : paintedAt, turn.id);
      if (posted !== null) this.remember(project.chat, posted, turn.session);
    };
    return {
      key: `turn:${turn.id}:${step.act}:${"page" in step ? step.page : ""}`,
      chat: project.chat,
      priority: pick.priority,
      at: finished ? (turn.finishedAt ?? turn.queuedAt) : turn.queuedAt,
      eligibleAt: pick.eligibleAt,
      gap: step.act === "draft" ? DRAFT_GAP_MS : MESSAGE_GAP_MS,
      run: () => this.paintCall(project.chat, topic, turn, step),
      done: show,
      abandon: (at) => (step.act === "post" ? this.sql.exec("UPDATE turns SET settled = 1 WHERE id = ?", turn.id) : show(null, at)),
    };
  }

  private paintCall(chat: number, topic: number, turn: Turn, step: PaintStep): Promise<Answer<unknown>> {
    switch (step.act) {
      case "post":
        return step.page === 0
          ? this.telegram.send(chat, topic, step.html, { replyTo: turn.message ?? undefined, silent: turn.state !== "finished" })
          : this.telegram.send(chat, topic, step.html);
      case "edit":
        return this.telegram.edit(chat, step.message, step.html);
      case "draft":
        return this.telegram.draft(chat, topic, draftId(turn.id), step.text);
      case "react":
        return this.telegram.react(chat, turn.message!, step.emoji);
    }
  }

  /** The alarm at the next thing due, from the rows: painting, the usage limit, doorbell retries,
   * schedules and topics to open (phase 2), and updates to forget. */
  private async reschedule(): Promise<void> {
    const now = Date.now();
    const due: number[] = [];
    // A running paint reschedules when it ends; until then, only its stall.
    if (this.pumping) due.push(now + PAINT_STALL_MS);
    else for (const job of this.jobs(now)) due.push(Math.max(job.eligibleAt, this.budgetAt(job.chat)));
    const until = this.setting("limited_until");
    if (until !== null) due.push(Number(until));
    for (const project of this.projects()) {
      const row = this.projectRow(project.name)!;
      if (this.socket(project.sprite) === null && this.waiting(project.name) && reachable(project) && (Number(row.rings) < DOORBELL_TRIES || row.told !== "unreachable")) {
        due.push((num(row.rang_at) ?? now) + RING_AGAIN_MS);
      }
      if (PHASE === 2 && project.topic === null && project.job === null) due.push(now + TOPIC_RETRY_MS);
    }
    for (const s of PHASE === 2 ? this.schedules() : []) {
      const next = nextFire(s.cron, this.timezone, s.lastFiredAt ?? s.createdAt);
      if (Number.isFinite(next)) due.push(next);
    }
    for (const ws of this.links()) due.push(attachment(ws).checkedAt + TOKEN_RECHECK_MS);
    const oldest = this.sql.exec("SELECT MIN(at) AS at FROM updates").one().at;
    if (oldest !== null) due.push(Number(oldest) + UPDATE_TTL_MS);
    if (due.length === 0) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(now, Math.min(...due)));
  }

  private note(chat: number, topic: number, html: string, replyTo: number | null, now: number): void {
    this.sql.exec("INSERT INTO notes (chat, topic, html, reply_to, created_at) VALUES (?, ?, ?, ?, ?)", chat, topic, html, replyTo, now);
  }

  private remember(chat: number, message: number, session: SessionId): void {
    this.sql.exec("INSERT OR IGNORE INTO messages (chat, message_id, session) VALUES (?, ?, ?)", chat, message, session);
  }

  private budgetAt(chat: number): number {
    return num(this.sql.exec("SELECT next_at FROM budget WHERE chat = ?", chat).toArray()[0]?.next_at ?? null) ?? 0;
  }

  private setBudget(chat: number, at: number): void {
    this.sql.exec("INSERT INTO budget (chat, next_at) VALUES (?, ?) ON CONFLICT (chat) DO UPDATE SET next_at = excluded.next_at", chat, at);
  }

  private setting(key: string): string | null {
    const row = this.sql.exec("SELECT value FROM settings WHERE key = ?", key).toArray()[0];
    return row ? String(row.value) : null;
  }

  private limitedUntil(now: number): number | null {
    const until = this.setting("limited_until");
    return until !== null && Number(until) > now ? Number(until) : null;
  }

  /** Whether the project has a turn waiting for its box. */
  /** Whether the project has work its box must be woken for: a queued turn, or land work due. */
  private waiting(project: string): boolean {
    if (num(this.projectRow(project)?.land_due ?? null) !== null) return true;
    return this.sql.exec("SELECT 1 FROM turns WHERE project = ? AND state = 'queued' LIMIT 1", project).toArray().length > 0;
  }

  private insertSession(s: Session): void {
    this.sql.exec("INSERT INTO sessions (id, project, created_at, last_turn_at, fresh) VALUES (?, ?, ?, ?, ?)", s.id, s.project, s.createdAt, s.lastTurnAt, s.fresh ? 1 : 0);
  }

  private insertTurn(t: Pick<Turn, "id" | "session" | "project" | "text" | "message">, now: number, reaction: string | null): void {
    const shown: Shown = { ...NOTHING_SHOWN, reaction };
    const added = this.sql.exec(
      "INSERT OR IGNORE INTO turns (id, session, project, text, message, state, queued_at, shown, steps) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, '[]')",
      t.id,
      t.session,
      t.project,
      t.text,
      t.message,
      now,
      JSON.stringify(shown),
    );
    if (added.rowsWritten === 0) return;
    if (t.id.startsWith("tg:")) this.post({ bot: t.project, session: t.session, role: "owner", text: t.text, turn: t.id }, now);
    if (t.id.startsWith("cron:")) this.post({ bot: t.project, session: t.session, role: "note", text: `Scheduled: ${t.text}`, turn: t.id }, now);
  }

  private setState(turn: string, state: TurnState): void {
    this.sql.exec("UPDATE turns SET state = ? WHERE id = ?", state, turn);
    this.turnChanged(turn);
  }

  private projectRow(name: string): Row | null {
    return this.sql.exec("SELECT * FROM projects WHERE name = ?", name).toArray()[0] ?? null;
  }

  private project(name: string): Project | null {
    const row = this.projectRow(name);
    return row ? toProject(row) : null;
  }

  private projects(): Project[] {
    return this.sql.exec("SELECT * FROM projects ORDER BY name").toArray().map(toProject);
  }

  private projectStates(): { project: Project; connected: boolean }[] {
    return this.projects().map((project) => ({ project, connected: this.socket(project.sprite) !== null }));
  }

  private projectAt(chat: number, topic: number): Project | null {
    const row = this.sql.exec("SELECT * FROM projects WHERE chat = ? AND topic = ?", chat, topic).toArray()[0];
    return row ? toProject(row) : null;
  }

  private projectOfSprite(sprite: string): Project | null {
    const row = this.sql.exec("SELECT * FROM projects WHERE sprite = ?", sprite).toArray()[0];
    return row ? toProject(row) : null;
  }

  private session(id: SessionId): Session | null {
    const row = this.sql.exec("SELECT * FROM sessions WHERE id = ?", id).toArray()[0];
    return row ? toSession(row) : null;
  }

  private sessionRef(id: SessionId): SessionRef | null {
    const s = this.session(id);
    return s ? { id: s.id, fresh: s.fresh } : null;
  }

  private sessionOfMessage(chat: number, message: number): Session | null {
    const row = this.sql.exec("SELECT session FROM messages WHERE chat = ? AND message_id = ?", chat, message).toArray()[0];
    return row ? this.session(String(row.session)) : null;
  }

  private turn(id: string): Turn | null {
    const row = this.sql.exec("SELECT * FROM turns WHERE id = ?", id).toArray()[0];
    return row ? toTurn(row) : null;
  }

  private turnsOf(session: SessionId): Turn[] {
    return this.sql.exec("SELECT * FROM turns WHERE session = ? ORDER BY queued_at, rowid", session).toArray().map(toTurn);
  }

  private schedules(): Schedule[] {
    return this.sql.exec("SELECT * FROM schedules ORDER BY created_at").toArray().map((r) => ({
      id: String(r.id),
      cron: String(r.cron),
      text: String(r.text),
      project: String(r.project),
      lastFiredAt: num(r.last_fired_at),
      createdAt: Number(r.created_at),
    }));
  }

  /** The Sprite's open link. A socket the Desk closed stays listed until its close handshake ends, which a dead peer
   * never finishes. */
  private socket(sprite: string): WebSocket | null {
    return this.links(sprite)[0] ?? null;
  }

  private links(sprite?: string): WebSocket[] {
    return this.ctx.getWebSockets(sprite).filter((ws) => ws.readyState === WebSocket.OPEN);
  }

  private send(ws: WebSocket, frame: DeskFrame): void {
    ws.send(JSON.stringify(frame));
  }
}

function toProject(r: Row): Project {
  return {
    name: String(r.name),
    chat: Number(r.chat),
    topic: num(r.topic),
    sprite: String(r.sprite),
    current: r.current === null ? null : String(r.current),
    lastActivityAt: num(r.last_activity_at),
    label: r.label === null || r.label === undefined ? null : String(r.label),
    job: r.job === null || r.job === undefined ? null : String(r.job),
    state: r.state === null || r.state === undefined ? null : (String(r.state) as BotState),
  };
}

function toSession(r: Row): Session {
  return { id: String(r.id), project: String(r.project), createdAt: Number(r.created_at), lastTurnAt: Number(r.last_turn_at), fresh: Number(r.fresh) === 1 };
}

function toTurn(r: Row): Turn {
  return {
    id: String(r.id),
    session: String(r.session),
    project: String(r.project),
    text: String(r.text),
    message: num(r.message),
    state: String(r.state) as TurnState,
    outcome: r.outcome === null ? null : json<Outcome>(r.outcome),
    reply: r.reply === null ? null : String(r.reply),
    usage: r.usage === null ? null : json<TurnUsage>(r.usage),
    queuedAt: Number(r.queued_at),
    startedAt: num(r.started_at),
    finishedAt: num(r.finished_at),
    shown: json<Shown>(r.shown),
    steps: json<Step[]>(r.steps),
  };
}

function toCard(r: Row): Card {
  return {
    id: String(r.id),
    chat: Number(r.chat),
    topic: Number(r.topic),
    session: r.session === null ? null : String(r.session),
    original: String(r.original),
    html: String(r.html),
    button: r.button === null ? null : json<Button>(r.button),
    message: num(r.message_id),
    shownHtml: r.shown_html === null ? null : String(r.shown_html),
    shownButton: Number(r.shown_button) === 1,
    createdAt: Number(r.created_at),
  };
}

/** The owner's one Desk. locationHint "enam": the Sprites run in Virginia, and the box links carry more frames than the
 * Desk makes Telegram calls (Telegram's webhooks enter Cloudflare in Amsterdam; weur would save about 80 ms per Telegram
 * call and cost about 160 ms per box round trip). A Durable Object never moves, so this is decided once. */
export function desk(env: Env): DurableObjectStub<Desk> {
  return env.DESK.get(env.DESK.idFromName(OWNER), { locationHint: "enam" });
}

export function attachment(ws: WebSocket): Attachment {
  return ws.deserializeAttachment() as Attachment;
}

function send(ws: WebSocket, frame: ServerFrame): void {
  try {
    ws.send(JSON.stringify(frame));
  } catch {
    // the device went away; it says hello again when it comes back
  }
}

function hangUp(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // already closed, or its close already answered by the runtime
  }
}

const VERBS: Record<Extract<Notice, { kind: "decided" }>["status"], string> = {
  approved: "approved",
  denied: "denied",
  active: "allowed",
  ended: "ended",
};

/** The text of the turn a decision adds to an idle session. It reports; Claude Code decides what follows. */
export function decisionPrompt(notice: Extract<Notice, { kind: "decided" }>): string {
  return `[bot] The owner ${VERBS[notice.status]} ${notice.id} with their passkey. If a tools execution waits on it, call resume with its execution id; otherwise carry on.`;
}

/** One line of a bot's chat, before it is stored. */
interface Post {
  bot: string;
  role: Role;
  text?: string;
  session?: string | null;
  turn?: string | null;
  outcome?: Outcome | null;
  clientId?: string | null;
  attachments?: AttachmentRef[];
  card?: CardView;
}

function botView(project: Project, online: boolean): BotView {
  return { id: project.name, name: project.label ?? project.name, online, state: project.state ?? "ready", job: project.job };
}

/** A finished turn's push line: the start of its reply, or what stopped it. */
function finishedLine(reply: string, outcome: Outcome): string {
  const words = reply.replace(/[#*_`>]/g, "").trim();
  if (outcome.kind === "done") return words || "Done.";
  return words || { stopped: "Stopped.", interrupted: "Interrupted.", error: "Stopped with an error.", limited: "Paused: the usage limit was reached.", "in-terminal": "That session is open in a terminal." }[outcome.kind as string] || "Finished.";
}

const DECIDED_CARD: Record<Extract<Notice, { kind: "decided" }>["status"], [CardView["state"], string]> = {
  approved: ["approved", "Approved"],
  active: ["approved", "Allowed"],
  denied: ["declined", "Denied"],
  ended: ["declined", "Ended"],
};

function toMessageView(r: Row): MessageView {
  return {
    id: Number(r.id),
    bot: String(r.bot),
    role: String(r.role) as Role,
    text: String(r.text),
    turn: r.turn === null ? null : String(r.turn),
    outcome: r.outcome === null ? null : json<Outcome>(r.outcome),
    clientId: r.client_id === null ? null : String(r.client_id),
    attachments: r.attachments === null || r.attachments === undefined ? [] : json<AttachmentRef[]>(r.attachments),
    card: r.card === null || r.card === undefined ? null : json<CardView>(r.card),
    at: Number(r.at),
  };
}

function turnView(turn: Turn): TurnView {
  return { id: turn.id, bot: turn.project, state: turn.state, steps: [...turn.steps] };
}

/** A bot still being made or deleted has no box to wake: its messages wait for the hello that makes it ready. */
function reachable(project: Project): boolean {
  return project.state === null || project.state === "ready";
}
