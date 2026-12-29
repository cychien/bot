// The box's one link to the Desk: a WebSocket the box dials, and a doorbell the Desk rings to wake the Sprite. The
// doorbell carries no work: it only makes the box dial (and may warm a session's process); the turn then arrives over
// the link like every other. A keep-warm ring from the Desk is the same request with no session.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type BoxFrame, type DeskFrame, type HarnessId, type SessionRef, UPDATE_CLOSE, WIRE_VERSION, parseDeskFrame, sessionRef } from "../../chat/src/wire.ts";
import type { Emit } from "./claude.ts";
import type { BoxConfig, Hold } from "./config.ts";
import type { Journal } from "./journal.ts";
import type { Delivery } from "./runtime/session.ts";
import { type Landed, landRepos } from "./land.ts";
import type { Outbound } from "./supervisor.ts";

export interface LinkHandlers {
  frame(frame: DeskFrame): void;
  /** The link opened and hello went out; the Desk is about to resend what it holds. */
  opened(): void;
  closed?(): void;
  /** The harnesses this machine runs, declared in hello. */
  harnesses?(): HarnessId[];
  /** The settings revision this machine runs, declared in hello; 0 for none. */
  settingsRev?(): number;
  /** The Desk acked durable frames through `seq`. */
  acked?(seq: number): void;
  retired?(): void;
  trialReady?(): void;
}

/** A terminal's backfill page, before the link numbers it. */
export type Backfill = Omit<Extract<BoxFrame, { t: "backfill" }>, "seq">;

export class DeskLink implements Outbound {
  private socket: WebSocket | null = null;
  private attempt = 0;
  private nextDialAt = 0;
  private hungUp = false;
  private welcomeBy: number | null = null;
  private closingSince: number | null = null;
  private dialedWith = "";
  /** The machine resumed and no doorbell has said why. */
  private unrung = false;
  private deskTakesResumed = false;
  private lastHeard = 0;
  private lastPing = 0;
  /** When the box last hung up on purpose: a ring after it is a reason to dial again. */
  hungUpAt: number | null = null;
  private readonly config: BoxConfig;
  private readonly journal: Journal;
  private readonly hot: () => string[];
  private readonly handlers: LinkHandlers;
  private buffered: DeskFrame[] | null = null;
  private readonly now: () => number;

  constructor(config: BoxConfig, journal: Journal, hot: () => string[], handlers: LinkHandlers, now: () => number = Date.now) {
    this.config = config;
    this.journal = journal;
    this.hot = hot;
    this.handlers = handlers;
    if (handlers.trialReady) this.buffered = [];
    this.now = now;
  }

  get open(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  /** Dial unless open, dialing, or still backing off from the last failure. `Authorization: Bearer <bot token>` on the
   * upgrade (Node's WebSocket takes headers). On open: hello, then every journal.unacked() frame in order. On a close
   * the box did not ask for, the next dial waits backoff(attempt). */
  dial(): void {
    if (this.socket !== null || this.now() < this.nextDialAt) return;
    this.hungUp = false;
    const token = this.config.botToken;
    const socket = new WebSocket(this.config.desk, { headers: { Authorization: "Bearer " + token } } as WebSocketInit);
    let helloUnrung = false;
    this.socket = socket;
    this.dialedWith = token;
    this.welcomeBy = this.now() + HANDSHAKE_MS;
    this.closingSince = null;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.attempt = 0;
      this.lastHeard = this.lastPing = this.now();
      const rev = this.handlers.settingsRev?.();
      helloUnrung = this.unrung;
      this.send({
        t: "hello",
        v: WIRE_VERSION,
        project: this.config.project.name,
        sprite: this.config.sprite,
        url: this.config.url.href,
        hot: this.hot(),
        repos: landRepos(this.config.land.runnerJson),
        caps: ["config", "terminal", "info", "setup", "warm", "steer", "steer-now", "choice", "native-start", "files", "release", "rest", "screen", "companion", "check", "freeze", "unattended", "worktrees", "recall", "keys"],
        harnesses: this.handlers.harnesses?.() ?? ["claude"],
        ...(rev ? { rev } : {}),
        ...(helloUnrung ? { resumed: true } : {}),
      });
      for (const frame of this.journal.unacked()) this.send(frame);
      if (token !== this.config.botToken) this.renew();
      this.handlers.opened();
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.lastHeard = this.now();
      if (typeof event.data === "string") this.receive(event.data);
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.handlers.closed?.();
      if (event.code === UPDATE_CLOSE) this.handlers.retired?.();
      if (event.code === 1000 && event.reason === "sleeping") {
        const rungSince = helloUnrung && this.welcomeBy !== null && !this.unrung;
        if (rungSince) return this.dial();
        this.hungUpAt = this.now();
        return;
      }
      if (this.hungUp) return;
      this.attempt += 1;
      const wait = backoff(this.attempt);
      const awaited = this.journal.unfinished().length > 0 || this.journal.unacked().length > 0;
      this.nextDialAt = this.now() + (awaited ? Math.min(wait, AWAITED_BACKOFF_MS) : wait);
    };
    socket.onerror = () => {};
  }

  keepalive(): void {
    const socket = this.socket;
    if (!socket) return;
    const now = this.now();
    if (socket.readyState === WebSocket.CLOSING) {
      // Its reason is still to come. Dialing before hearing `sleeping` leaves the Desk a link to a machine about to pause.
      this.closingSince ??= now;
      if (now - this.closingSince >= CLOSING_MS) this.drop();
      return;
    }
    const timedOut = this.welcomeBy !== null ? now >= this.welcomeBy : now - this.lastHeard >= SILENT_MS;
    if (timedOut) return this.drop();
    if (!this.open) return;
    if (now - this.lastPing >= PING_MS) {
      this.lastPing = now;
      socket.send("ping");
    }
  }

  private drop(): void {
    const socket = this.socket;
    this.socket = null;
    socket?.close(4000, "silent");
  }

  /** The machine resumed, most likely for the Desk: ask it now, since the doorbell can be seconds behind. */
  resumed(): void {
    this.resetBackoff();
    if (this.socket !== null || !this.deskTakesResumed) return;
    this.unrung = true;
    this.dial();
  }

  /** The doorbell rang, so the machine is wanted. */
  rung(): void {
    this.unrung = false;
    this.dialNow();
  }

  /** Past any backoff and any socket that cannot get through. */
  private dialNow(): void {
    this.resetBackoff();
    this.keepalive();
    const state = this.socket?.readyState;
    const outdated = state === WebSocket.CONNECTING && this.dialedWith !== this.config.botToken;
    if (outdated || state === WebSocket.CLOSING) this.drop();
    this.dial();
  }

  renew(): void {
    if (this.open) this.send({ t: "renew", token: this.config.botToken });
    else if (this.unrung) this.dialNow();
  }

  /** The Desk learns a Sprite's repositories only from its hello. */
  redial(): void {
    if (this.socket === null) return;
    const socket = this.socket;
    this.socket = null;
    socket.close(1000, "repositories changed");
    this.resetBackoff();
    this.dial();
  }

  /** Dial at once on the next chance: the doorbell rang, or the Sprite just woke, so the last failure is old news. */
  resetBackoff(): void {
    this.attempt = 0;
    this.nextDialAt = 0;
  }

  /** The hold policy ended the link: send `leaving`, close 1000. The Desk rings the doorbell for the next turn. */
  hangUp(): void {
    if (this.socket === null) return;
    if (this.open) this.send({ t: "leaving" });
    this.hungUp = true;
    this.hungUpAt = this.now();
    const socket = this.socket;
    this.socket = null;
    socket.close(1000, "leaving");
  }

  /** Durable frames get the next seq and go to the journal before the socket, which is returned; progress is sent if
   * open, else dropped. */
  emit(frame: Emit | Landed | Backfill): number | null {
    if (frame.t === "progress") {
      if (this.open) this.send(frame);
      return null;
    }
    if (frame.t === "delta") {
      this.draft(frame);
      return null;
    }
    if (frame.t === "finished") {
      this.drafts.delete(frame.turn);
      this.streaming.delete(frame.turn);
    }
    const durable = { ...frame, seq: this.journal.nextSeq() } as Extract<BoxFrame, { seq: number }>;
    this.journal.record({ k: "frame", frame: durable });
    if (this.open) this.send(durable);
    return durable.seq;
  }

  private streaming = new Set<string>();
  private drafts = new Map<string, Extract<Emit, { t: "delta" }>>();
  private draftTimer: ReturnType<typeof setTimeout> | null = null;

  private draft(frame: Extract<Emit, { t: "delta" }>): void {
    if (!this.open) return;
    if (!this.streaming.has(frame.turn)) {
      this.streaming.add(frame.turn);
      this.send(frame);
    } else this.drafts.set(frame.turn, frame);
    this.draftTimer ??= setTimeout(() => {
      this.draftTimer = null;
      const due = [...this.drafts.values()];
      this.drafts.clear();
      if (this.open) for (const d of due) this.send(d);
    }, DRAFT_MS);
  }

  private receive(data: string): void {
    const frame = parseDeskFrame(data);
    if (!frame) return;
    if (this.buffered) {
      this.buffered.push(frame);
      if (frame.t === "welcome") this.handlers.trialReady?.();
      return;
    }
    this.apply(frame);
  }

  serve(): void {
    const frames = this.buffered;
    this.buffered = null;
    for (const frame of frames ?? []) this.apply(frame);
  }

  private apply(frame: DeskFrame): void {
    if (frame.t === "welcome") {
      this.welcomeBy = null;
      this.unrung = false;
      this.deskTakesResumed = frame.caps?.includes("resumed") ?? false;
    }
    if (frame.t === "ack") {
      this.journal.record({ k: "acked", seq: frame.seq });
      this.handlers.acked?.(frame.seq);
    } else this.handlers.frame(frame);
  }

  /** A frame that is not durable, if the link is open: what the bot offers (its slash commands, its models), which the
   * next open sends again, or a request the Desk repeats until it is answered. Says whether it went. */
  sendOffer(frame: Extract<BoxFrame, { t: "retire" | "commands" | "models" | "library" | "synced" | "busy" | "reseed" | "view" | "switched" | "forgotten" | "setup" | "setup-turn" | "file" | "rested" | "companion" | "stalled" | "checked" | "worktrees" }>): boolean {
    if (this.open) this.send(frame);
    return this.open;
  }

  private send(frame: BoxFrame): void {
    this.socket?.send(JSON.stringify(frame));
  }
}

export const HANDSHAKE_MS = 10_000;
export const PING_MS = 10_000;
export const DRAFT_MS = 100;
export const SILENT_MS = 30_000;
export const CLOSING_MS = 5_000;
export const BACKOFF_FIRST_MS = 500;
export const BACKOFF_MAX_MS = 30_000;
/** The longest wait while the owner waits for a turn here. */
export const AWAITED_BACKOFF_MS = 5_000;

/** 0.5 s doubling to 30 s, with jitter of a fifth either way; attempt 1 is the first retry. */
export function backoff(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (0.8 + 0.4 * random()));
}

const BODY_LIMIT = 4096;

/** The doorbell: `POST /doorbell` with `{ warm: SessionRef | null }`, answered 202 at once (the Sprite is awake, which
 * is all the request was for), then `ring(warm)`: dial, and start the hinted session's process at the same time. The
 * Sprite's URL is private to the Fly organization, so Fly has authenticated the request before it arrives. Any other
 * request: 404, and nothing else happens. */
export class Doorbell {
  private server: Server | null = null;
  private readonly port: number;
  private readonly ring: (warm: SessionRef | null) => void;

  private readonly accept?: (delivery: Delivery) => boolean;

  constructor(port: number, ring: (warm: SessionRef | null) => void, accept?: (delivery: Delivery) => boolean) {
    this.port = port;
    this.ring = ring;
    this.accept = accept;
  }

  /** Resolves with the port it listens on (the configured one, or the one picked for port 0). */
  listen(host = this.port === 0 ? "127.0.0.1" : undefined): Promise<number> {
    const server = createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/doorbell") {
        res.writeHead(404).end();
        return;
      }
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > BODY_LIMIT) req.destroy();
      });
      req.on("end", () => {
        if (this.accept) {
          let data;
          try { data = JSON.parse(body); } catch { data = null; }
          if (data?.session) {
            res.writeHead(this.accept(data.session) ? 204 : 403).end();
            return;
          }
        }
        res.writeHead(202).end();
        this.ring(warmHint(body));
      });
    });
    this.server = server;
    return new Promise((resolve) => server.listen(this.port, host, () => resolve((server.address() as AddressInfo).port)));
  }

  close(): void {
    this.server?.close();
  }
}

/** The session named in a doorbell body, or null for a keep-warm ring or anything malformed. */
export function warmHint(body: string): SessionRef | null {
  try {
    return sessionRef((JSON.parse(body) as { warm?: unknown } | null)?.warm);
  } catch {
    return null;
  }
}

/** What the link should do now, from the hold policy and the box's state:
 *   closed and (a turn in flight, frames to deliver, or a ring since the last hang-up) -> dial
 *   open, nothing in flight or unacked, and graceS since the last activity or ring -> hang up
 *   else stay
 * A hot process alone keeps nothing open: it lives on through a warm Sprite, and the doorbell brings the link back.
 * While the gateway's pool holds the machine the box never hangs up: the pool has the Desk close the link before a sleep. */
export type HoldAction = "dial" | "hang-up" | "stay";

export interface HoldState {
  open: boolean;
  pooled: boolean;
  busy: boolean;
  unacked: number;
  lastActivity: number;
  rangAt: number | null;
  hungUpAt: number | null;
}

export function holdAction(hold: Hold, state: HoldState, now: number): HoldAction {
  if (!state.open) {
    const rang = state.rangAt !== null && (state.hungUpAt === null || state.rangAt > state.hungUpAt);
    return state.busy || state.unacked > 0 || rang ? "dial" : "stay";
  }
  if (state.pooled || state.busy || state.unacked > 0) return "stay";
  return now - Math.max(state.lastActivity, state.rangAt ?? 0) >= hold.graceS * 1000 ? "hang-up" : "stay";
}

export { WIRE_VERSION };
