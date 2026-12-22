// The WebSockets a harness opens to its model, each piped to one the box opens to the gateway. One that died while the
// machine slept still looks open, and the harness would wait minutes on it, so the box ends them after a sleep. Only a
// nap leaves them a chance to carry the next turn, if they answer a ping. A new handshake would cost the turn time, so
// when one is expected the box opens the upstream half again first, and the harness's own dial finds it waiting.
import { createHash, randomBytes } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { type Credential, type Target, type Upstream, endToEnd } from "./upstream.ts";

const SPARES = 2;
const REMEMBERED = 8;
/** Nobody answers a spare's pings, which the provider sends every 20 s. */
const SPARE_MS = 30_000;
const SPARE_WAIT_MS = 3_000;
/** The model pings every 20 s. Once a ping met a sleeping machine, the socket can stall for as long as the sleep was. */
const NAP_MS = 15_000;
/** Several round trips to the model. */
export const ANSWER_MS = 1_000;
const ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const PING = 0x09;
const PONG = 0x0a;
/** What tells one turn or one dial from another. Every other header says who asks, and for which conversation, and must
 * match. A harness, too, keeps a socket for the turns after the one it was opened in. */
const PER_TURN = new Set(["sec-websocket-key", "traceparent", "tracestate", "x-codex-turn-metadata"]);

interface Ask {
  target: Target;
  headers: IncomingHttpHeaders;
  /** Its place in the order the harness last spoke on each. */
  used: number;
}

/** A socket the harness holds. */
interface Line {
  key: string;
  /** Null while it is being opened. */
  upstream: Duplex | null;
  /** The machine has slept since it last answered. */
  doubted: boolean;
}

interface Opened {
  headers: IncomingHttpHeaders;
  socket: Duplex;
  /** What the model said before anyone listened. */
  early: Buffer;
}

class Refused extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`The model socket was refused with ${status}`);
    this.status = status;
  }
}

/** The upstream half of a model socket, opened before the harness asks for it. */
class Spare {
  private opened: Opened | null = null;
  private readonly early: Buffer[] = [];
  private readonly dialing = new AbortController();
  private readonly ready: Promise<void>;
  private readonly expiry: NodeJS.Timeout;
  private readonly until = Date.now() + SPARE_MS;
  private readonly ended: () => void;

  constructor(dial: (signal: AbortSignal) => Promise<Opened>, ended: () => void) {
    this.ended = ended;
    this.expiry = setTimeout(this.end, SPARE_MS).unref();
    this.ready = dial(this.dialing.signal).then((opened) => {
      this.opened = opened;
      this.early.push(opened.early);
      opened.socket.on("data", this.hear).on("error", this.end).on("close", this.end);
    }).catch(this.end);
  }

  /** By the clock, since a timer stands still while the machine sleeps. */
  get expired(): boolean {
    return Date.now() > this.until;
  }

  /** The socket, the caller's from here on, or null when there is none to be had soon. */
  async take(): Promise<Opened | null> {
    await Promise.race([this.ready, delay(SPARE_WAIT_MS, undefined, { ref: false })]);
    const opened = this.opened;
    if (!opened || this.expired) {
      this.end();
      return null;
    }
    clearTimeout(this.expiry);
    opened.socket.off("data", this.hear).off("error", this.end).off("close", this.end);
    return { ...opened, early: Buffer.concat(this.early) };
  }

  readonly end = (): void => {
    clearTimeout(this.expiry);
    this.dialing.abort();
    this.opened?.socket.destroy();
    this.opened = null;
    this.ended();
  };

  private readonly hear = (chunk: Buffer): void => {
    this.early.push(chunk);
  };
}

export class ModelSockets {
  private readonly open = new Map<Duplex, Line>();
  private readonly asks = new Map<string, Ask>();
  private readonly spares = new Map<string, Spare>();
  private uses = 0;
  private readonly gateway: Upstream;
  private readonly credential: Credential;

  constructor(gateway: Upstream, credential: Credential) {
    this.gateway = gateway;
    this.credential = credential;
  }

  async upgrade(req: IncomingMessage, downstream: Duplex, head: Buffer, target: Target): Promise<void> {
    const ask: Ask = { target, headers: req.headers, used: ++this.uses };
    const key = identity(ask);
    const line: Line = { key, upstream: null, doubted: false };
    const left = new AbortController();
    this.open.set(downstream, line);
    downstream.on("error", () => downstream.destroy());
    downstream.on("close", () => {
      this.open.delete(downstream);
      left.abort();
    });
    try {
      const opened = (await this.takeSpare(key, req)) ?? (await this.dial(ask, left.signal));
      if (downstream.destroyed) return void opened.socket.destroy();
      this.remember(key, ask);
      line.upstream = opened.socket;
      join(downstream, head, opened, () => {
        ask.used = ++this.uses;
      });
    } catch (error) {
      const status = error instanceof Refused ? error.status : 502;
      downstream.end(`HTTP/1.1 ${status} Request failed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
  }

  /** The machine slept: ends the sockets, save those that answer after a nap. */
  awoke(slept: number): void {
    for (const spare of [...this.spares.values()]) spare.end();
    for (const [downstream, line] of [...this.open]) {
      if (line.upstream && slept < NAP_MS) this.challenge(downstream, line, line.upstream);
      else this.hangUp(downstream);
    }
  }

  /** Forgotten at once, not when the close is reported: the next one may be opened right away. */
  private hangUp(downstream: Duplex): void {
    this.open.delete(downstream);
    downstream.destroy();
  }

  private challenge(downstream: Duplex, line: Line, upstream: Duplex): void {
    const word = randomBytes(8);
    const silent = setTimeout(() => this.hangUp(downstream), ANSWER_MS);
    const hear = (chunk: Buffer) => {
      if (!chunk.includes(word)) return;
      clearTimeout(silent);
      upstream.off("data", hear);
      line.doubted = false;
      this.spares.get(line.key)?.end();
    };
    line.doubted = true;
    upstream.on("data", hear).on("close", () => clearTimeout(silent));
    upstream.write(ping(word));
  }

  /** A turn is expected: open again the sockets last spoken on that the harness no longer has, or may have lost. */
  reopen(): void {
    for (const spare of [...this.spares.values()]) if (spare.expired) spare.end();
    const held = new Set([...this.open.values()].filter((line) => !line.doubted).map((line) => line.key));
    const last = [...this.asks].sort(([, a], [, b]) => b.used - a.used).slice(0, SPARES);
    for (const [key, ask] of last) {
      if (held.has(key) || this.spares.has(key)) continue;
      const headers = { ...ask.headers, "sec-websocket-key": randomBytes(16).toString("base64") };
      const spare: Spare = new Spare((signal) => this.dial({ ...ask, headers }, signal), () => {
        if (this.spares.get(key) === spare) this.spares.delete(key);
      });
      this.spares.set(key, spare);
    }
  }

  end(): void {
    for (const spare of [...this.spares.values()]) spare.end();
    for (const downstream of [...this.open.keys()]) this.hangUp(downstream);
  }

  private async takeSpare(key: string, req: IncomingMessage): Promise<Opened | null> {
    const spare = this.spares.get(key);
    this.spares.delete(key);
    const opened = await spare?.take();
    return opened ? { ...opened, headers: { ...opened.headers, "sec-websocket-accept": acceptOf(String(req.headers["sec-websocket-key"])) } } : null;
  }

  private remember(key: string, ask: Ask): void {
    this.asks.set(key, ask);
    if (this.asks.size <= REMEMBERED) return;
    const [oldest] = [...this.asks].reduce((a, b) => (b[1].used < a[1].used ? b : a));
    this.asks.delete(oldest);
  }

  private async dial({ target, headers }: Ask, signal: AbortSignal): Promise<Opened> {
    const token = await this.credential(target.scope).catch(() => null);
    if (!token) throw new Refused(503);
    return new Promise((resolve, reject) => {
      const request = this.gateway.request(target.url, {
        signal, headers: { ...endToEnd(headers), authorization: `Bearer ${token}`, connection: "Upgrade", upgrade: "websocket" },
      });
      request.on("response", (response) => {
        response.resume();
        reject(new Refused(response.statusCode && response.statusCode >= 400 ? response.statusCode : 502));
      });
      request.on("error", () => reject(new Refused(502)));
      request.on("upgrade", (response, socket, early) => {
        const accepted = response.statusCode === 101 && response.headers.upgrade?.toLowerCase() === "websocket" &&
          response.headers["sec-websocket-accept"] === acceptOf(String(headers["sec-websocket-key"]));
        if (accepted) return resolve({ headers: response.headers, socket, early });
        socket.destroy();
        reject(new Refused(502));
      });
      request.end();
    });
  }
}

function identity({ target, headers }: Ask): string {
  const lasting = Object.entries(headers).filter(([name]) => !PER_TURN.has(name)).sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify([target.url.href, lasting]);
}

function acceptOf(key: string): string {
  return createHash("sha1").update(key + ACCEPT_GUID).digest("base64");
}

function ping(payload: Buffer): Buffer {
  const mask = Buffer.alloc(4);
  return Buffer.concat([Buffer.from([0x80 | PING, 0x80 | payload.length]), mask, payload]);
}

function join(downstream: Duplex, head: Buffer, { headers, socket, early }: Opened, spoke: () => void): void {
  downstream.on("close", () => socket.destroy());
  socket.on("error", () => downstream.destroy());
  socket.on("close", () => downstream.destroy());
  const lines = ["HTTP/1.1 101 Switching Protocols", "Connection: Upgrade", "Upgrade: websocket"];
  for (const [name, value] of Object.entries(endToEnd(headers))) if (value !== undefined) lines.push(`${name}: ${value}`);
  downstream.write(lines.join("\r\n") + "\r\n\r\n");
  if (early.length) downstream.write(early);
  if (head.length) socket.write(head);
  downstream.pipe(socket).pipe(downstream);
  downstream.on("data", (chunk: Buffer) => {
    if ((chunk[0]! & 0x0f) !== PONG) spoke();
  });
}
