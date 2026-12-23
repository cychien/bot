// Screen: one per ticket, for one look of the owner at a bot's screen. It pairs the owner's device with the bot's box and
// relays VNC between them, so none of it passes through the Desk. The box hears when both are there. Text frames pass
// too: how far the machine is, to the device, and what fits the device, to the box. VNC starts over with every
// connection, so when a side leaves, the other goes too, with its reason, and whoever comes back asks for a new ticket.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { type TerminalSide, hangUp, newTicket, other, sideOf } from "./terminal";
import { SCREEN_PAIRED, screenDevice } from "./wire";

export interface ScreenClaims {
  /** Only this account's devices may dial the ticket. */
  account: string;
  /** The bot's Sprite: only its box may dial the ticket. */
  sprite: string;
}

/** Codes a side may close with. Any other says that the connection was lost. */
const passes = (code: number) => code === 1000 || (code >= 4000 && code < 5000);
const LOST = 4001;
/** Both sides are awake once there is a ticket, so one that is not there by now lost its way. The device asks again. */
export const PAIRED_WITHIN_MS = 20_000;

export function screen(env: Env, ticket: string): DurableObjectStub<Screen> {
  return env.SCREENS.get(env.SCREENS.idFromName(ticket), { locationHint: "enam" });
}

export const newScreenTicket = () => newTicket("ts");

export class Screen extends DurableObject<Env> {
  async open(claims: ScreenClaims, now = Date.now()): Promise<void> {
    await this.ctx.storage.put("claims", claims);
    await this.ctx.storage.setAlarm(now + PAIRED_WITHIN_MS);
  }

  /** A side's socket, after the Worker checked who is dialing: `x-side`, the box's `x-sprite`, the device's `x-account`. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
    const side = request.headers.get("x-side");
    if (side !== "device" && side !== "box") return new Response(null, { status: 400 });
    const claims = await this.ctx.storage.get<ScreenClaims>("claims");
    if (!claims || this.live(side)) return new Response(null, { status: 410 });
    if (request.headers.get(side === "box" ? "x-sprite" : "x-account") !== (side === "box" ? claims.sprite : claims.account)) return new Response(null, { status: 403 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [side]);
    const [device, box] = [this.live("device"), this.live("box")];
    if (device && box) {
      await this.ctx.storage.deleteAlarm();
      const early: string | null = device.deserializeAttachment();
      if (early !== null) box.send(early);
      box.send(SCREEN_PAIRED);
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): void {
    const side = sideOf(this.ctx.getTags(ws));
    if (!side) return;
    const peer = this.live(other(side));
    if (!peer) {
      if (side === "device" && typeof data === "string" && screenDevice(data)) ws.serializeAttachment(data);
      return;
    }
    try {
      peer.send(data);
    } catch {
      // the peer is closing, and its close ends the look
    }
  }

  async webSocketClose(_ws: WebSocket, code: number, reason: string): Promise<void> {
    await (passes(code) ? this.end(code, reason) : this.end(LOST, "lost"));
  }

  async webSocketError(): Promise<void> {
    await this.end(LOST, "lost");
  }

  async alarm(): Promise<void> {
    await this.end(LOST, "expired");
  }

  private async end(code: number, reason: string): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) hangUp(ws, code, reason);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  private live(side: TerminalSide): WebSocket | undefined {
    return this.ctx.getWebSockets(side).find((ws) => ws.readyState === WebSocket.OPEN);
  }
}
