// The box's one link to the Desk: a WebSocket the box dials (no public address is needed, so the laptop works behind
// any NAT), and, on a cloud box, a doorbell the Desk rings to wake it. The doorbell carries no work: it only makes the
// box dial; the turn then arrives over the link like every other. So the laptop and the cloud box share one delivery
// path, and moving from phase 1 to phase 2 adds a doorbell, not a protocol.
import { createServer, type Server } from "node:http";
import { type BoxFrame, type DeskFrame, type SessionRef, WIRE_VERSION, parseDeskFrame } from "../../chat/src/wire.ts";
import type { Emit } from "./claude.ts";
import type { BoxConfig, Hold } from "./config.ts";
import type { Journal } from "./journal.ts";
import type { Outbound } from "./supervisor.ts";

export interface LinkHandlers {
  frame(frame: DeskFrame): void;
  /** The link opened and hello went out; the Desk is about to resend what it holds. */
  opened(): void;
}

export class DeskLink implements Outbound {
  private socket: WebSocket | null = null;
  private attempt = 0;
  private readonly config: BoxConfig;
  private readonly journal: Journal;
  private readonly hot: () => string[];
  private readonly handlers: LinkHandlers;

  constructor(config: BoxConfig, journal: Journal, hot: () => string[], handlers: LinkHandlers) {
    this.config = config;
    this.journal = journal;
    this.hot = hot;
    this.handlers = handlers;
  }

  get open(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  /** Dial unless open or dialing. `Authorization: Bearer <machine token>` on the upgrade (Node's WebSocket takes
   * headers). On open: hello { v: WIRE_VERSION, box, slots, hot }, then every journal.unacked() frame in order. On
   * close or error: dial again after backoff(attempt), unless hung up on purpose. */
  dial(): void {
    throw new Error("not implemented");
  }

  /** The hold policy ended the link: send `leaving`, close 1000. The Desk rings the doorbell for the next turn. */
  hangUp(): void {
    throw new Error("not implemented");
  }

  /** Durable frames get the next seq and go to the journal before the socket; progress is sent if open, else dropped. */
  emit(frame: Emit): void {
    // if frame.t === "progress": open && send(frame); return
    // durable = { ...frame, seq: journal.nextSeq() }; journal.record({ k: "frame", frame: durable }); open && send(durable)
    throw new Error("not implemented");
  }

  private receive(data: string): void {
    // frame = parseDeskFrame(data) ?? return; ack -> journal.record({ k: "acked", seq }); else handlers.frame(frame)
    throw new Error("not implemented");
  }

  private send(frame: BoxFrame): void {
    this.socket?.send(JSON.stringify(frame));
  }
}

/** 0.5 s doubling to 30 s, with jitter; reset on a successful open. A laptop waking from sleep dials at once (the
 * daemon sees a timer that fired far too late and resets the attempt). */
export function backoff(attempt: number): number {
  throw new Error("not implemented");
}

/** The doorbell: `POST /doorbell` with `Authorization: Bearer <secret>` and `{ warm: SessionRef | null }`, answered 202
 * at once (the box is awake, which is all the request was for), then `ring(warm)`: dial, and start the hinted session's
 * process at the same time. Any other request: 404, and nothing else happens. */
export class Doorbell {
  private server: Server | null = null;
  private readonly port: number;
  private readonly secret: string;
  private readonly ring: (warm: SessionRef | null) => void;

  constructor(port: number, secret: string, ring: (warm: SessionRef | null) => void) {
    this.port = port;
    this.secret = secret;
    this.ring = ring;
  }

  listen(): void {
    // this.server = createServer((req, res) => constant-time check of the bearer; 202 + ring() | 404).listen(port)
    throw new Error("not implemented");
  }

  close(): void {
    this.server?.close();
  }
}

/** What the link should do now, from the hold policy and the box's state:
 *   always:     closed -> dial; open -> stay
 *   while-busy: closed and (rang, or busy, or a hot process) -> dial
 *               open and not busy and now - lastActivity >= graceS -> hang up (the supervisor ends the processes too)
 *               else stay */
export type HoldAction = "dial" | "hang-up" | "stay";

export function holdAction(hold: Hold, state: { open: boolean; busy: boolean; hot: number; lastActivity: number; rangAt: number | null }, now: number): HoldAction {
  throw new Error("not implemented");
}

export { WIRE_VERSION };
