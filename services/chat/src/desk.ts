// The Desk: one Durable Object for the owner. It holds the conversations, the sessions they map to, the turns on their
// way to a box, the boxes' WebSockets, and the approval cards. It decides nothing about the work: every owner message
// is a turn for Claude Code, and Claude Code decides what to do. The Desk routes, delivers, and paints.
//
//   Telegram -> Worker -> receive()      persist the turn, answer the webhook with the ack, dispatch
//   box -> WebSocket -> webSocketMessage  apply durable frames (monotonic), paint progress, send the reply
//   gateway -> BotRpc -> notice()         approval cards; a decision wakes an idle session with a turn
//   alarm()                               repaints, doorbell retries, the plan's usage limit, pruning
//
// One object, because one owner sends a few messages an hour and every path above touches the same few rows: a second
// object would add a hop to every event for no concurrency anyone needs. Box links are hibernatable WebSockets, so an
// idle month costs no duration.
import { DurableObject } from "cloudflare:workers";
import type { Notice } from "../../gateway/src/contract";
import type { Env } from "./env";
import type { BoxLoad, BoxSpec, Command, Inbound, Session, Thread, Turn } from "./model";
import { Telegram } from "./telegram";
import type { BoxFrame, DeskFrame, SessionId, SessionRef } from "./wire";

/** The webhook's acknowledgement, which the Worker turns into the 200 that carries a reaction. */
export interface Ack {
  chat: number;
  message: number;
  emoji: "👀" | "📴" | "⏳";
}

/** What a hibernated socket remembers. */
interface Attachment {
  box: string;
}

const UPDATE_TTL_MS = 24 * 3600_000;
const DOORBELL_TRIES = 3;

export class Desk extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly telegram: Telegram;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.telegram = new Telegram(env.TELEGRAM_BOT_TOKEN ?? "");
    // ctx.setWebSocketAutoResponse(ping -> pong): a box's keepalive never wakes the object.
    // CREATE TABLE IF NOT EXISTS
    //   updates  (id INTEGER PRIMARY KEY, at INTEGER)                      -- Telegram retries, deduped
    //   threads  (key TEXT PRIMARY KEY, chat, topic, current, workspace, box)
    //   sessions (id TEXT PRIMARY KEY, thread, box, workspace, created_at, last_turn_at, fresh)
    //   turns    (id TEXT PRIMARY KEY, session, thread, text, state, outcome, reply, usage, queued_at, started_at,
    //             finished_at, shown, steps, painted_at, paint_due)
    //   messages (chat, message_id, session, PRIMARY KEY (chat, message_id))  -- bot message -> session, for replies
    //   cards    (id TEXT PRIMARY KEY, chat, message_id, session, html, state) -- approval cards by ticket/grant id
    //   boxes    (name TEXT PRIMARY KEY, rang_at, rings, offline_told)        -- doorbell state only; links are sockets
    //   schedules (id TEXT PRIMARY KEY, cron, text, chat, topic, lane, workspace, last_fired_at, created_at)
    //   budget   (chat INTEGER PRIMARY KEY, next_at)                          -- Telegram's ~1 message/s per chat
    //   settings (key TEXT PRIMARY KEY, value)                               -- limited_until
    throw new Error("not implemented");
  }

  /** One owner message. Idempotent on the update id. Persists before answering, so a turn Telegram saw acknowledged
   * is never lost; the doorbell and every Telegram call go to waitUntil, off the acknowledgement's path. */
  async receive(inbound: Inbound): Promise<Ack> {
    // if updates has inbound.update -> return { ..., emoji: "👀" }
    // insert update; thread = loadOrCreateThread(chat, topic)
    // s = said(inbound.text)
    // command -> ctx.waitUntil(this.command(thread, s.command, inbound)); return 👀
    // prompt:
    //   repliedTo = inbound.replyTo ? session of messages(chat, replyTo) : null
    //   box = chooseBox(boxes(env), thread.box, this.connected())   -- null: tell the owner no box is configured
    //   p = plan(thread, repliedTo, current(thread), box, crypto.randomUUID(), now)
    //   start -> insert p.session; thread.current = p.session.id  |  continue -> thread.current = p.session.id
    //   insert turn { id: `tg:${chat}:${update}`, session, state: "queued", text, queuedAt: now }
    //   await this.dispatch(p.session.id)     -- a socket send is synchronous; a doorbell is waitUntil inside
    //   emoji = reach(...) is "wait" ? "📴" : reach is "limited" ? "⏳" : "👀"
    throw new Error("not implemented");
  }

  /** A box's WebSocket, after the Worker checked its machine token and matched it to a configured box (`x-box`). */
  async fetch(request: Request): Promise<Response> {
    // pair = new WebSocketPair(); this.ctx.acceptWebSocket(pair[1], [box]); serializeAttachment({ box })
    // an older socket of the same box is closed (1000, "replaced"): one link per box
    // return new Response(null, { status: 101, webSocket: pair[0] })
    throw new Error("not implemented");
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    // box = attachment(ws).box; frame = parseBoxFrame(text) ?? return
    // await this.apply(box, ws, frame)
    throw new Error("not implemented");
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    // Nothing to store: whether a box is connected is read from ctx.getWebSockets(box). Turns it held stay as they
    // are; `sent` ones go again on its next hello, accepted ones come back finished from its journal.
  }

  /** From the gateway, through BotRpc. */
  async notice(notice: Notice): Promise<void> {
    // ticket | grant:
    //   session = notice.session ? sessions.get(notice.session) : null      -- a laptop session the bot did not start
    //   thread = session ? threads.get(session.thread) : the owner's private chat, topic 0
    //   card = approvalCard(notice); id = telegram.send(thread.chat, thread.topic, card.html, { buttons: [card.button] })
    //   insert cards (notice.ticket ?? notice.grant, chat, id, session, html)        -- idempotent on the id
    // decided:
    //   card = cards.get(notice.id) ?? return; telegram.edit(card.chat, card.message_id, decidedCard(notice, card.html))
    //   if card.session && !busy(turns of card.session):
    //     insert turn { id: `notice:${notice.id}`, session: card.session, text: decisionPrompt(notice) }  -- idempotent
    //     dispatch(card.session)
    // Why a turn: a session that asked for approval and ended its turn would otherwise wait for the owner to say
    // "go on"; the decision itself is that message. A session still working (blocked in the tools's resume) is
    // left alone: it sees the decision there.
    throw new Error("not implemented");
  }

  async alarm(): Promise<void> {
    // Every due time is derived from rows, so a lost alarm is recovered by the next one set:
    //   turns with paint_due <= now           -> this.paint(turn) and clear paint_due
    //   settings.limited_until <= now          -> clear it; dispatch every session with a queued turn
    //   boxes rang_at + RING_AGAIN_MS <= now with queued turns and no socket
    //                                          -> ring again while rings < DOORBELL_TRIES, then tell the owner once
    //   schedules with dueFire(...)            -> insert turn { id: fireTurnId, session: new, thread: the schedule's
    //                                            topic, lane: cron } (idempotent on the id); last_fired_at = fireAt;
    //                                            dispatch
    //   updates older than UPDATE_TTL_MS       -> delete
    //   setAlarm(min of the next due times), or none
    throw new Error("not implemented");
  }

  /** Send the session's oldest queued turn, if nothing of it is on the wire: one turn per session in flight, so the
   * box maps each Claude Code `result` to exactly one turn. Sessions are independent: any number run at once, up to
   * each box's slots, and a full box only queues its own lane's new turns. When a turn finishes, every queued turn of
   * that box is dispatched again, oldest first. */
  private async dispatch(session: SessionId): Promise<void> {
    // s = sessions.get(session); turns = turns of s ordered by queued_at
    // if busy(turns) -> return; next = first queued ?? return
    // r = reach(spec(s.box), this.boxLoad().get(s.box), rangAt(s.box), limitedUntil(), now)
    // full    -> the turn stays queued; its topic's view shows "queued behind n"; nothing else
    // send    -> this.socket(s.box).send(frame({ t: "turn", turn: next.id, session: { id, workspace, fresh }, text }))
    //            next.state = "sent"
    // ring    -> if ringAgain: boxes.rang_at = now, rings += 1
    //            ctx.waitUntil(this.ring(spec, { id, workspace, fresh }) + telegram.typing)
    //            setAlarm(now + RING_AGAIN_MS)
    // wait    -> tell the owner waitingLine(offline) once per box outage (boxes.offline_told)
    // limited -> tell the owner once; setAlarm(until)
    throw new Error("not implemented");
  }

  /** One frame from `box`. Durable frames are acked back by seq after they are stored. */
  private async apply(box: string, ws: WebSocket, frame: BoxFrame): Promise<void> {
    // hello    -> boxes.rings = 0, rang_at = null, offline_told = 0; send welcome { limitedUntil }
    //             for t of resendOnHello(turns of this box's sessions, sessions on box): socket send, state "sent"
    // accepted -> advance; sessions.fresh = 0
    // started  -> advance; this.paint(turn)
    // progress -> steps = last 5 of steps + frame.steps; paint_due = max(now, painted_at + REPAINT_MS); setAlarm
    // finished -> advance; this.paint(turn); limited -> settings.limited_until = limitedUntil(outcome)
    //             dispatch(session)                                  -- the next queued turn of that session
    // leaving  -> nothing: the socket closes next and the next turn rings
    // durable  -> ws.send(frame({ t: "ack", seq }))
    throw new Error("not implemented");
  }

  private async command(thread: Thread, command: Command, inbound: Inbound): Promise<void> {
    // new       -> thread.current = null; "Next message starts a new session."
    // stop      -> running turn of thread.current ? socket(box).send({ t: "stop", session }) : "Nothing is running."
    // status    -> statusReport(boxes with connected, current session, running turn)
    // usage     -> usageReport(await env.GATEWAY.usage({ since: start of today in TIMEZONE, until: now, session: null }))
    // workspace -> name ? set thread.workspace (a name the box maps to a folder; checked by the box) : show it
    // cron add  -> cronProblem ? say it : topic = telegram.createTopic(chat, "⏰ " + text cut to 40); insert schedule
    //              { lane: cron, workspace: thread.workspace }; reply with nextFire; set the alarm
    // cron list -> each schedule with its next fire; cron rm -> delete (its topic stays, with its history)
    // box       -> name ? pin thread.box (must be in BOXES) : show the order
    throw new Error("not implemented");
  }

  /** POST the box's doorbell with `{ warm: SessionRef | null }`: the session the waiting turn is for, so the box starts
   * its Claude Code process while it dials, instead of after the turn arrives (the spawn is the longest hop of a wake).
   * A hint, not work: the turn itself still comes over the link. A leaked doorbell secret wakes the box and warms a
   * session it already has, nothing more. */
  private async ring(box: BoxSpec, warm: SessionRef | null): Promise<void> {
    throw new Error("not implemented");
  }

  /** Bring the chat to `view(turn)`: run `paintSteps(view, shown)` one call at a time, storing `painted(...)` after each
   * success and every posted message id in `messages` (so a reply to it finds the session). A failed call stops the
   * pass and sets paint_due for the alarm; the next pass lists it again. The only code that talks to Telegram about a
   * turn.
   *
   * Every topic shares one private chat, and Telegram allows about one message a second per chat, so all turns draw
   * from one budget per chat (`budget.next_at`). When several turns want to paint at once, the order is: final replies,
   * then approval cards, then the status of turns that just started, then progress; progress of one turn is coalesced
   * to its latest view, and the streaming draft (`sendMessageDraft`) is refreshed last. */
  private async paint(turn: Turn): Promise<void> {
    throw new Error("not implemented");
  }

  private socket(box: string): WebSocket | null {
    return this.ctx.getWebSockets(box)[0] ?? null;
  }

  private connected(): Set<string> {
    // new Set(ctx.getWebSockets().map(ws => attachment(ws).box))
    throw new Error("not implemented");
  }

  /** Every configured box's load: connected from the sockets, running from the busy sessions pinned to it. */
  private boxLoad(): Map<string, BoxLoad> {
    throw new Error("not implemented");
  }

  private send(ws: WebSocket, frame: DeskFrame): void {
    ws.send(JSON.stringify(frame));
  }

  private load(): { threads: Thread[]; sessions: Session[]; turns: Turn[] } {
    throw new Error("not implemented");
  }
}

/** The owner's one Desk. locationHint "enam": the cloud boxes run in Virginia (Sprites cannot choose a region), and
 * the box link carries far more frames than Telegram calls (painting is rate-limited to about one a second). Telegram
 * does not document where its servers are. A Durable Object never moves, so this is decided once: measure the
 * webhook-to-ack time before the first deploy. */
export function desk(env: Env): DurableObjectStub<Desk> {
  return env.DESK.get(env.DESK.idFromName("owner"), { locationHint: "enam" });
}

export function attachment(ws: WebSocket): Attachment {
  return ws.deserializeAttachment() as Attachment;
}

/** The text of the turn a decision adds to an idle session. It reports; Claude Code decides what follows. */
export function decisionPrompt(notice: Extract<Notice, { kind: "decided" }>): string {
  // `[bot] The owner ${approved|denied|allowed|declined} ${id} with their passkey. If a tools execution waits on it,
  //  call resume with its execution id; otherwise carry on.`
  throw new Error("not implemented");
}

export { DOORBELL_TRIES, UPDATE_TTL_MS };
