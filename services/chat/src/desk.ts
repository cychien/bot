// The Desk: one Durable Object for the owner. It holds the projects (each a topic and a Sprite), the sessions in them,
// the turns on their way to a Sprite's box, the boxes' WebSockets, schedules, and the approval cards. It decides nothing
// about the work: every owner message is a turn for Claude Code, and Claude Code decides what to do. The Desk routes,
// delivers, wakes, keeps warm, and paints.
//
//   Telegram -> Worker -> receive()      persist the turn, answer the webhook with the ack, dispatch
//   box -> WebSocket -> webSocketMessage  apply durable frames (monotonic), paint progress, send the reply
//   gateway -> ChatRpc -> notice()        approval cards; a decision wakes an idle session with a turn
//   alarm()                               repaints, doorbell retries, keep-warm, schedules, the usage limit, pruning
//
// One object, because one owner sends a few messages an hour and every path above touches the same few rows: a second
// object would add a hop to every event for no concurrency anyone needs. Box links are hibernatable WebSockets, so an
// idle month costs no duration. In phase 1 its alarm does nothing: no doorbell, no keep-warm, no schedule fires.
import { DurableObject } from "cloudflare:workers";
import type { Notice } from "../../gateway/src/contract";
import type { Env } from "./env";
import type { Command, Inbound, Project, Session, Turn } from "./model";
import { Telegram } from "./telegram";
import type { BoxFrame, DeskFrame, SessionId, SessionRef } from "./wire";

/** The webhook's acknowledgement, which the Worker turns into the 200 that carries a reaction. */
export interface Ack {
  chat: number;
  message: number;
  emoji: "👀" | "📴" | "⏳";
}

/** What a hibernated socket remembers: the Sprite (and so the project) on the other end. */
interface Attachment {
  sprite: string;
}

/** The one owner today; the Desk's name carries it, so a second owner gets a separate Desk with no data to move. */
export const OWNER = "owner";

const UPDATE_TTL_MS = 24 * 3600_000;
const DOORBELL_TRIES = 3;

export class Desk extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly telegram: Telegram;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.telegram = new Telegram(env.TELEGRAM_API_TOKEN ?? "");
    // ctx.setWebSocketAutoResponse(ping -> pong): a box's keepalive never wakes the object.
    // CREATE TABLE IF NOT EXISTS
    //   updates   (id INTEGER PRIMARY KEY, at INTEGER)                      -- Telegram retries, deduped
    //   projects  (name TEXT PRIMARY KEY, chat, topic, sprite UNIQUE, url, current, last_activity_at,
    //              rang_at, rings, warm_rang_at, unprovisioned_told)        -- one per topic; doorbell and keep-warm state
    //   sessions  (id TEXT PRIMARY KEY, project, created_at, last_turn_at, fresh)
    //   turns     (id TEXT PRIMARY KEY, session, project, text, state, outcome, reply, usage, queued_at, started_at,
    //              finished_at, shown, steps, painted_at, paint_due)
    //   messages  (chat, message_id, session, PRIMARY KEY (chat, message_id))  -- bot message -> session, for replies
    //   cards     (id TEXT PRIMARY KEY, chat, message_id, session, html, state) -- approval cards by ticket/grant id
    //   schedules (id TEXT PRIMARY KEY, cron, text, project, last_fired_at, created_at)
    //   budget    (chat INTEGER PRIMARY KEY, next_at)                          -- Telegram's ~1 message/s per chat
    //   settings  (key TEXT PRIMARY KEY, value)                               -- limited_until
    throw new Error("not implemented");
  }

  /** One owner message. Idempotent on the update id. Persists before answering, so a turn Telegram saw acknowledged
   * is never lost; the doorbell and every Telegram call go to waitUntil, off the acknowledgement's path. */
  async receive(inbound: Inbound): Promise<Ack> {
    // if updates has inbound.update -> return { ..., emoji: "👀" }
    // insert update; s = said(inbound.text)
    // command -> ctx.waitUntil(this.command(project of (chat, topic) | null, s.command, inbound)); return 👀
    // prompt:
    //   project = projects by (chat, topic) ?? tell the owner to use a project's topic or `/project new`; return 👀
    //   repliedTo = inbound.replyTo ? session of messages(chat, replyTo) : null
    //   p = plan(project, repliedTo, current(project), crypto.randomUUID(), now)
    //   start -> insert p.session; project.current = p.session.id  |  continue -> project.current = p.session.id
    //   insert turn { id: `tg:${chat}:${update}`, session, project, state: "queued", text, queuedAt: now }
    //   project.last_activity_at = now; await this.dispatch(p.session.id); set the alarm for keep-warm
    //   emoji = reach(...) is "unprovisioned" ? "📴" : reach is "limited" ? "⏳" : "👀"
    throw new Error("not implemented");
  }

  /** A box's WebSocket, after the Worker checked its bot token (`x-sprite`): 403 unless the Sprite is a project's.
   * An older socket of the same Sprite is closed (1000, "replaced"): one link per Sprite. */
  async fetch(request: Request): Promise<Response> {
    // pair = new WebSocketPair(); this.ctx.acceptWebSocket(pair[1], [sprite]); serializeAttachment({ sprite })
    // return new Response(null, { status: 101, webSocket: pair[0] })
    throw new Error("not implemented");
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    // sprite = attachment(ws).sprite; frame = parseBoxFrame(text) ?? return
    // await this.apply(sprite, ws, frame)
    throw new Error("not implemented");
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    // Nothing to store: whether a Sprite is connected is read from ctx.getWebSockets(sprite). Turns it held stay as
    // they are; `sent` ones go again on its next hello, accepted ones come back finished from its journal.
  }

  /** From the gateway, through ChatRpc (phase 2 only). */
  async notice(notice: Notice): Promise<void> {
    // ticket | grant:
    //   session = notice.session ? sessions.get(notice.session) : null      -- a terminal session the bot did not start
    //   project = session ? projects.get(session.project) : the project whose Sprite is notice.machine
    //   where = project ? (project.chat, project.topic) : the owner's private chat, topic 0
    //   card = approvalCard(notice); id = telegram.send(where, card.html, { buttons: [card.button] })
    //   insert cards (notice.ticket ?? notice.grant, chat, id, session, html)        -- idempotent on the id
    // decided:
    //   card = cards.get(notice.id) ?? return; telegram.edit(card.chat, card.message_id, decidedCard(notice, card.html))
    //   if card.session && !busy(turns of card.session):
    //     insert turn { id: `notice:${notice.id}`, session: card.session, text: decisionPrompt(notice) }  -- idempotent
    //     dispatch(card.session)
    // Why a turn: a session that asked for approval and ended its turn would otherwise wait for the owner to say
    // "go on"; the decision itself is that message. A session still working (blocked in tools' resume) is left alone:
    // it sees the decision there.
    throw new Error("not implemented");
  }

  async alarm(): Promise<void> {
    // phase 1 -> return, setting nothing.
    // Every due time is derived from rows, so a lost alarm is recovered by the next one set:
    //   turns with paint_due <= now          -> this.paint(turn) and clear paint_due
    //   settings.limited_until <= now         -> clear it; dispatch every session with a queued turn
    //   projects rang_at + RING_AGAIN_MS <= now with queued turns and no socket
    //                                         -> ring again while rings < DOORBELL_TRIES, then tell the owner once
    //   projects with keepWarmAt(...) <= now  -> ctx.waitUntil(this.ring(project, null)); warm_rang_at = now
    //   schedules with dueFire(...)           -> insert turn { id: fireTurnId, session: new, project: the schedule's }
    //                                            (idempotent on the id); last_fired_at = fireAt; dispatch
    //   updates older than UPDATE_TTL_MS      -> delete
    //   setAlarm(min of the next due times), or none
    throw new Error("not implemented");
  }

  /** Send the session's oldest queued turn, if nothing of it is on the wire: one turn per session in flight, so the
   * box maps each Claude Code `result` to exactly one turn. Sessions are independent: any number of a project run at
   * once on its Sprite. */
  private async dispatch(session: SessionId): Promise<void> {
    // s = sessions.get(session); project = projects.get(s.project); turns = turns of s ordered by queued_at
    // if busy(turns) -> return; next = first queued ?? return
    // r = reach(project, this.socket(project.sprite) !== null, project.rang_at, limitedUntil(), now)
    // send          -> this.socket(project.sprite).send(frame({ t: "turn", turn: next.id, session: { id, fresh }, text }))
    //                  next.state = "sent"
    // ring          -> if ringAgain: rang_at = now, rings += 1
    //                  ctx.waitUntil(this.ring(project, { id, fresh }) + telegram.typing); setAlarm(now + RING_AGAIN_MS)
    // unprovisioned -> tell the owner once per project that its Sprite has not connected yet (unprovisioned_told)
    // limited       -> tell the owner once; setAlarm(until)
    throw new Error("not implemented");
  }

  /** One frame from `sprite`. Durable frames are acked back by seq after they are stored. */
  private async apply(sprite: string, ws: WebSocket, frame: BoxFrame): Promise<void> {
    // hello    -> projects.url = frame.url; rings = 0, rang_at = null, unprovisioned_told = 0;
    //             send welcome { limitedUntil }; for t of resendOnHello(turns of the project): send, state "sent"
    // accepted -> advance; sessions.fresh = 0
    // started  -> advance; this.paint(turn)
    // progress -> steps = last 5 of steps + frame.steps; paint_due = max(now, painted_at + REPAINT_MS); setAlarm
    // finished -> advance; this.paint(turn); limited -> settings.limited_until = limitedUntil(outcome)
    //             last_activity_at = now; dispatch(session)               -- the next queued turn of that session
    // leaving  -> nothing: the socket closes next and the next turn rings
    // durable  -> ws.send(frame({ t: "ack", seq }))
    throw new Error("not implemented");
  }

  private async command(project: Project | null, command: Command, inbound: Inbound): Promise<void> {
    // new         -> project.current = null; "Next message starts a new session."
    // stop        -> running turn of project.current ? socket(sprite).send({ t: "stop", session }) : "Nothing is running."
    // status      -> statusReport(projects with connected, this project's current session, its running turn)
    // usage       -> usageReport(await env.TELEMETRY.usage({ since: start of today in TIMEZONE, until: now,
    //                session: null }), await env.GATEWAY.spending({ since, until }))
    // project new -> name taken ? say so : topic = telegram.createTopic(chat, name); insert project { sprite: name,
    //                url: null }; reply in the topic how to provision it (services/sprites)
    // project list -> each project with its Sprite's state (connected, asleep, unprovisioned) and last activity
    // cron add    -> cronProblem ? say it : create the schedule's own project (topic "⏰ " + text cut to 40, Sprite
    //                `cron-<id>`) and insert the schedule; reply with nextFire; set the alarm
    // cron list   -> each schedule with its next fire; cron rm -> delete it (its project and topic stay, with history)
    throw new Error("not implemented");
  }

  /** POST the project's doorbell with `{ warm: SessionRef | null }`, authenticated with SPRITES_TOKEN (the URL is
   * private to the Fly organization). Any request wakes the Sprite; `warm` names the session the waiting turn is for,
   * so the box starts its Claude Code process while it dials, instead of after the turn arrives. A keep-warm ring sends
   * null. A hint, not work: the turn itself still comes over the link. */
  private async ring(project: Project, warm: SessionRef | null): Promise<void> {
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
   * to its latest view, and the streaming draft (`sendMessageDraft`, at most about 3 updates a second) comes last. */
  private async paint(turn: Turn): Promise<void> {
    throw new Error("not implemented");
  }

  private socket(sprite: string): WebSocket | null {
    return this.ctx.getWebSockets(sprite)[0] ?? null;
  }

  private send(ws: WebSocket, frame: DeskFrame): void {
    ws.send(JSON.stringify(frame));
  }

  private load(): { projects: Project[]; sessions: Session[]; turns: Turn[] } {
    throw new Error("not implemented");
  }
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

/** The text of the turn a decision adds to an idle session. It reports; Claude Code decides what follows. */
export function decisionPrompt(notice: Extract<Notice, { kind: "decided" }>): string {
  // `[bot] The owner ${approved|denied|allowed|declined} ${id} with their passkey. If a tools execution waits on it,
  //  call resume with its execution id; otherwise carry on.`
  throw new Error("not implemented");
}

export { DOORBELL_TRIES, UPDATE_TTL_MS };
