// Terminal: one per ticket. It pairs the owner's device socket with the PTY socket a bot's box dials, and relays
// between them, so terminal bytes never pass through the Desk. Binary frames carry PTY bytes; text frames carry the
// device's size, {"cols","rows"}, and to the box TERMINAL_REDRAW when a device joins, since a TUI draws only what
// changed and the new device has seen nothing. A second socket from one side replaces the first. A side that drops (a phone that
// slept, a deploy) may dial again within TERMINAL_REDIAL_MS. The box closing on purpose (its TUI exited), the Desk's
// end (the owner went back to chat), a side away past its time, or a pair quiet for TERMINAL_IDLE_MS ends the terminal
// for good, and the Desk then has the box write back what was said in it.
import { DurableObject } from "cloudflare:workers";
import { FOUNDER, accountId } from "../../gateway/src/identity";
import { deskOf } from "./desk";
import type { Env } from "./env";
import { TERMINAL_READY, TERMINAL_REDIAL_MS, TERMINAL_REDRAW, TERMINAL_WAIT } from "./wire";

export const TICKET_TTL_MS = 60_000;
export const TERMINAL_IDLE_MS = 30 * 60_000;
/** How stale the idle alarm may run: activity moves it at most this often. */
const TOUCH_EVERY_MS = 60_000;
const HELD_OUTPUT_BYTES = 1 << 20;

export type TerminalSide = "device" | "box";

export interface TicketClaims {
  ticket: string;
  /** Only this account's devices may dial the ticket; the founder's when unset. */
  account?: string;
  bot: string;
  /** The bot's Sprite: only its box may dial the ticket. */
  sprite: string;
  session: string;
  writerEpoch: number;
}

export type TerminalEnd = "closed" | "expired" | "idle";

interface Stored {
  claims: TicketClaims;
  openedAt: number;
  ended: TerminalEnd | null;
  size: string | null;
}

export function terminal(env: Env, ticket: string): DurableObjectStub<Terminal> {
  return env.TERMINALS.get(env.TERMINALS.idFromName(ticket), { locationHint: "enam" });
}

export function newTicket(kind: "tt" | "ts" | "tc" = "tt"): string {
  const bytes = crypto.getRandomValues(new Uint8Array(17));
  return `${kind}_${btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").slice(0, 22)}`;
}

export class Terminal extends DurableObject<Env> {
  private touchedAt = 0;
  private readonly output: ArrayBuffer[] = [];
  private outputBytes = 0;

  async open(claims: TicketClaims, now = Date.now()): Promise<void> {
    if (await this.ctx.storage.get<Stored>("terminal")) return;
    await this.ctx.storage.put("terminal", { claims, openedAt: now, ended: null, size: null } satisfies Stored);
    await this.ctx.storage.setAlarm(now + TICKET_TTL_MS);
  }

  async state(): Promise<{ claims: TicketClaims; ended: TerminalEnd | null; paired: boolean } | null> {
    const stored = await this.ctx.storage.get<Stored>("terminal");
    return stored ? { claims: stored.claims, ended: stored.ended, paired: this.paired() } : null;
  }

  /** A side's socket, after the Worker checked who is dialing: `x-side`, the box's `x-sprite`, the device's `x-account`. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
    const side = request.headers.get("x-side");
    if (side !== "device" && side !== "box") return new Response(null, { status: 400 });
    const stored = await this.ctx.storage.get<Stored>("terminal");
    if (!stored || stored.ended) return new Response(null, { status: 410 });
    if (side === "box" && request.headers.get("x-sprite") !== stored.claims.sprite) return new Response(null, { status: 403 });
    if (side === "device" && request.headers.get("x-account") !== (stored.claims.account ?? FOUNDER)) return new Response(null, { status: 403 });
    const olds = this.live(side);
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [side]);
    for (const old of olds) hangUp(old, 1000, "replaced");
    if (this.paired()) {
      for (const device of this.live("device")) device.send(TERMINAL_READY);
      if (side === "box" && stored.size) pair[1].send(stored.size);
      if (side === "device") {
        for (const bytes of this.output.splice(0)) pair[1].send(bytes);
        this.outputBytes = 0;
        for (const box of this.live("box")) box.send(TERMINAL_REDRAW);
      }
      await this.touch(Date.now(), true);
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const side = sideOf(this.ctx.getTags(ws));
    if (!side) return;
    if (side === "device" && typeof data === "string") {
      const stored = await this.ctx.storage.get<Stored>("terminal");
      if (stored && !stored.ended) await this.ctx.storage.put("terminal", { ...stored, size: data } satisfies Stored);
    }
    const peers = this.live(other(side));
    if (side === "box" && peers.length === 0 && typeof data !== "string" && this.outputBytes + data.byteLength <= HELD_OUTPUT_BYTES) {
      this.output.push(data);
      this.outputBytes += data.byteLength;
    }
    for (const peer of peers) {
      try {
        peer.send(data);
      } catch {
        // the peer is closing; its close ends the terminal
      }
    }
    await this.touch(Date.now(), false);
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    const side = sideOf(this.ctx.getTags(ws));
    if (side && this.live(side).some((live) => live !== ws)) return;
    if (side === "box" && code === 1000) return this.end("closed");
    if (side === "box") for (const device of this.live("device")) device.send(TERMINAL_WAIT);
    const stored = await this.ctx.storage.get<Stored>("terminal");
    if (stored && !stored.ended) await this.ctx.storage.setAlarm(Date.now() + TERMINAL_REDIAL_MS);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws, 1006);
  }

  async alarm(): Promise<void> {
    const stored = await this.ctx.storage.get<Stored>("terminal");
    if (!stored || stored.ended) return;
    await this.end(this.paired() ? "idle" : "expired");
  }

  async end(why: TerminalEnd): Promise<void> {
    const stored = await this.ctx.storage.get<Stored>("terminal");
    if (!stored || stored.ended) return;
    await this.ctx.storage.put("terminal", { ...stored, ended: why } satisfies Stored);
    this.output.length = 0;
    this.outputBytes = 0;
    await this.ctx.storage.deleteAlarm();
    for (const ws of this.ctx.getWebSockets()) hangUp(ws, 1000, why);
    await deskOf(this.env, accountId(stored.claims.account ?? FOUNDER)).terminalEnded(stored.claims.session, stored.claims.writerEpoch);
  }

  private live(side: TerminalSide): WebSocket[] {
    return this.ctx.getWebSockets(side).filter((ws) => ws.readyState === WebSocket.OPEN);
  }

  private paired(): boolean {
    return this.live("device").length > 0 && this.live("box").length > 0;
  }

  private async touch(now: number, force: boolean): Promise<void> {
    if (!this.paired() || (!force && now - this.touchedAt < TOUCH_EVERY_MS)) return;
    this.touchedAt = now;
    await this.ctx.storage.setAlarm(now + TERMINAL_IDLE_MS);
  }
}

export function sideOf(tags: string[]): TerminalSide | null {
  return tags.includes("device") ? "device" : tags.includes("box") ? "box" : null;
}

export function other(side: TerminalSide): TerminalSide {
  return side === "device" ? "box" : "device";
}

export function hangUp(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // already closed
  }
}
