// The WebSockets a harness opens to its model, each piped to one the box opens to the gateway. Before a sleep the box
// leaves the upstream half with the relay, if that can hold it, and takes it up again after: the harness never notices,
// and the model still has the conversation. Any other died while the machine slept, and the harness would wait minutes on
// it, so the box ends it. Only a nap leaves it a chance to carry the next turn, if it answers a ping. A new handshake
// would cost the turn time, so when one is expected the box opens the upstream half again first, and the harness's own
// dial finds it waiting.
import { createHash, randomBytes } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { Stall } from "../../chat/src/wire.ts";
import { type ModelWatch, Unreached, through, unreached } from "./outage.ts";
import { type Credential, type Target, type Upstream, endToEnd, identity } from "./upstream.ts";

const REMEMBERED = 32;
/** Nobody answers a spare's pings, which the provider sends every 20 s. */
const SPARE_MS = 30_000;
const SPARE_WAIT_MS = 3_000;
/** The model pings every 20 s. Once a ping met a sleeping machine, the socket can stall for as long as the sleep was. */
const NAP_MS = 15_000;
/** Several round trips to the model. */
export const ANSWER_MS = 1_000;
const ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const CLOSE = 0x08;
const PING = 0x09;
/** How the relay hands sockets over (services/egress/src/lines.ts). */
const TICKET = "x-bucky-line";
const LEAVE = Buffer.from([0x10, 0x04]);
const GOODBYE = Buffer.concat([Buffer.from([0x80 | CLOSE, LEAVE.length]), LEAVE]);
const LEAVE_WAIT_MS = 2_000;
const TAKE_UP_WAIT_MS = 5_000;
/** The relay holds one until 55 minutes after its opening. */
const HELD_MS = 50 * 60_000;
/** It holds only one whose messages stand alone, each compressed without a look at those before it. */
const STANDING_ALONE = "permessage-deflate; client_no_context_takeover; server_no_context_takeover";

interface Ask {
  target: Target;
  headers: IncomingHttpHeaders;
}

/** A socket the harness holds. */
interface Line {
  key: string;
  ask: Ask;
  /** Null while it is being opened, or left with the relay. */
  upstream: Opened | null;
  /** The machine has slept since it last answered. */
  doubted: boolean;
  left: Left | null;
}

/** An upstream half that the relay holds. */
interface Left {
  opened: Opened;
  /** Whether the relay took it. */
  taken: Promise<boolean>;
  /** What the harness said since. */
  unsaid: Buffer[];
  hear: (chunk: Buffer) => void;
  coming: boolean;
}

interface Opened {
  headers: IncomingHttpHeaders;
  at: number;
  ticket: string | null;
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
  /** What the harness asked for, the newest last. */
  private readonly asks = new Map<string, Ask>();
  private readonly spares = new Map<string, Spare>();
  private readonly gateway: Upstream;
  private readonly credential: Credential;
  private readonly watch: () => ModelWatch;

  constructor(gateway: Upstream, credential: Credential, watch: () => ModelWatch) {
    this.gateway = gateway;
    this.credential = credential;
    this.watch = watch;
  }

  async upgrade(req: IncomingMessage, downstream: Duplex, head: Buffer, target: Target): Promise<void> {
    const ask: Ask = { target, headers: req.headers };
    const key = identity(target, req.headers);
    const line: Line = { key, ask, upstream: null, doubted: false, left: null };
    const { session } = target;
    const unanswered = (stall: Stall, since?: number) => session !== undefined && this.watch().unanswered(session, stall, since);
    const gone = new AbortController();
    this.open.set(downstream, line);
    downstream.on("error", () => downstream.destroy());
    downstream.on("close", () => {
      this.open.delete(downstream);
      gone.abort();
      line.upstream?.socket.destroy();
    });
    try {
      const opened = (await this.takeSpare(key, req))
        ?? (await through(() => this.dial(ask, gone.signal), gone.signal, (since) => unanswered("unreachable", since)));
      if (downstream.destroyed) return void opened.socket.destroy();
      if (session !== undefined) this.watch().answered(session);
      this.remember(key, ask);
      downstream.write(greeting(opened.headers));
      if (head.length) opened.socket.write(head);
      this.join(downstream, line, opened);
    } catch (error) {
      const status = error instanceof Refused ? error.status : 503;
      if (error instanceof Refused && (status === 429 || status >= 500)) unanswered("busy");
      downstream.end(`HTTP/1.1 ${status} Request failed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
  }

  /** The machine is about to sleep: leaves with the relay what it can hold. */
  async leave(): Promise<void> {
    await Promise.all([...this.open].map(([downstream, line]) => {
      if (!line.upstream?.ticket || line.doubted) return;
      return this.leaveOne(downstream, line, line.upstream);
    }));
  }

  /** The machine slept: ends the sockets, save those the relay holds, or that answer after a nap. */
  awoke(slept: number): void {
    for (const spare of [...this.spares.values()]) spare.end();
    for (const [downstream, line] of [...this.open]) {
      if (line.left && !line.left.coming && Date.now() - line.left.opened.at < HELD_MS) continue;
      if (line.upstream && slept < NAP_MS) this.challenge(downstream, line, line.upstream.socket);
      else this.hangUp(downstream);
    }
  }

  private async leaveOne(downstream: Duplex, line: Line, opened: Opened): Promise<void> {
    const { socket } = opened;
    const unsaid: Buffer[] = [];
    const hear = (chunk: Buffer) => {
      unsaid.push(chunk);
      void this.takeUp(downstream, line);
    };
    line.upstream = null;
    downstream.unpipe(socket);
    socket.unpipe(downstream);
    const taken = untilEnd(socket).then((heard) => {
      const held = heard.subarray(-GOODBYE.length).equals(GOODBYE);
      if (held) downstream.write(heard.subarray(0, -GOODBYE.length));
      return held;
    });
    line.left = { opened, taken, unsaid, hear, coming: false };
    downstream.on("data", hear).resume();
    socket.write(frame(CLOSE, LEAVE));
    if (!(await taken)) this.hangUp(downstream);
  }

  /** Takes the upstream half of `line` up again, or leaves the harness to dial, which finds the new one waiting. */
  private async takeUp(downstream: Duplex, line: Line): Promise<void> {
    const { left } = line;
    if (!left || left.coming) return;
    left.coming = true;
    if (!(await left.taken)) return;
    const dialing = new AbortController();
    const giveUp = () => dialing.abort();
    const late = setTimeout(giveUp, TAKE_UP_WAIT_MS);
    downstream.on("close", giveUp);
    try {
      const opened = await this.dial(anew(line.ask, { [TICKET]: left.opened.ticket! }), dialing.signal);
      if (downstream.destroyed) return void opened.socket.destroy();
      if (opened.ticket !== left.opened.ticket) {
        this.hangUp(downstream);
        return this.spare(line.key, () => Promise.resolve(opened));
      }
      downstream.off("data", left.hear);
      for (const bytes of left.unsaid) opened.socket.write(bytes);
      line.left = null;
      this.join(downstream, line, { ...opened, at: left.opened.at });
    } catch {
      this.hangUp(downstream);
    } finally {
      clearTimeout(late);
      downstream.off("close", giveUp);
    }
  }

  private join(downstream: Duplex, line: Line, opened: Opened): void {
    const { socket, early } = opened;
    const lost = () => {
      if (line.upstream === opened) downstream.destroy();
    };
    line.upstream = opened;
    socket.on("error", lost).on("close", lost);
    if (early.length) downstream.write(early);
    downstream.pipe(socket).pipe(downstream);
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
    upstream.write(frame(PING, word));
  }

  /** A turn is expected in one of `conversations`, by the ids their harness gave them: open again the sockets of theirs
   * that it no longer has, or may have lost. */
  reopen(conversations: readonly string[]): void {
    for (const spare of [...this.spares.values()]) if (spare.expired) spare.end();
    const held = new Set([...this.open.values()].filter((line) => !line.doubted).map((line) => line.key));
    for (const conversation of conversations) {
      const last = this.lastAsk(conversation);
      if (!last) continue;
      const [key, ask] = last;
      for (const [downstream, line] of this.open) if (line.key === key) void this.takeUp(downstream, line);
      if (!held.has(key) && !this.spares.has(key)) this.spare(key, (signal) => this.dial(anew(ask), signal));
    }
  }

  private spare(key: string, dial: (signal: AbortSignal) => Promise<Opened>): void {
    const spare: Spare = new Spare(dial, () => {
      if (this.spares.get(key) === spare) this.spares.delete(key);
    });
    this.spares.set(key, spare);
  }

  end(): void {
    for (const spare of [...this.spares.values()]) spare.end();
    for (const downstream of [...this.open.keys()]) this.hangUp(downstream);
  }

  /** The newest of those that name it most often. A subagent's names the conversation it works for too, but less often. */
  private lastAsk(conversation: string): [string, Ask] | null {
    const names = ([, { headers }]: [string, Ask]) => Object.values(headers).filter((value) => value === conversation).length;
    const [last] = [...this.asks].reverse().sort((a, b) => names(b) - names(a));
    return last && names(last) > 0 ? last : null;
  }

  private async takeSpare(key: string, req: IncomingMessage): Promise<Opened | null> {
    const spare = this.spares.get(key);
    this.spares.delete(key);
    const opened = await spare?.take();
    return opened ? { ...opened, headers: { ...opened.headers, "sec-websocket-accept": acceptOf(String(req.headers["sec-websocket-key"])) } } : null;
  }

  private remember(key: string, ask: Ask): void {
    this.asks.delete(key);
    this.asks.set(key, ask);
    if (this.asks.size > REMEMBERED) this.asks.delete(this.asks.keys().next().value!);
  }

  private async dial({ target, headers }: Ask, signal: AbortSignal): Promise<Opened> {
    const token = await this.credential(target.scope);
    if (!token) throw new Refused(503);
    return new Promise((resolve, reject) => {
      const offered = headers["sec-websocket-extensions"]?.includes("permessage-deflate") ? { "sec-websocket-extensions": STANDING_ALONE } : {};
      const request = this.gateway.request(target.url, {
        signal, headers: { ...endToEnd(headers), ...offered, authorization: `Bearer ${token}`, connection: "Upgrade", upgrade: "websocket" },
      });
      request.on("response", (response) => {
        response.resume();
        const { statusCode: status = 502 } = response;
        reject(unreached(status) ? new Unreached(`The model could not be reached (${status})`) : new Refused(status >= 400 ? status : 502));
      });
      request.on("error", (error) => reject(error instanceof Unreached ? error : new Unreached(error.message)));
      request.on("upgrade", (response, socket, early) => {
        const accepted = response.statusCode === 101 && response.headers.upgrade?.toLowerCase() === "websocket" &&
          response.headers["sec-websocket-accept"] === acceptOf(String(headers["sec-websocket-key"]));
        const { [TICKET]: ticket, ...rest } = response.headers;
        if (accepted) return resolve({ headers: rest, at: Date.now(), ticket: typeof ticket === "string" ? ticket : null, socket, early });
        socket.destroy();
        reject(new Refused(502));
      });
      request.end();
    });
  }
}

function acceptOf(key: string): string {
  return createHash("sha1").update(key + ACCEPT_GUID).digest("base64");
}

/** The same ask, for another socket. */
function anew(ask: Ask, extra: IncomingHttpHeaders = {}): Ask {
  return { ...ask, headers: { ...ask.headers, ...extra, "sec-websocket-key": randomBytes(16).toString("base64") } };
}

function frame(opcode: number, payload: Buffer): Buffer {
  const mask = Buffer.alloc(4);
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | payload.length]), mask, payload]);
}

function greeting(headers: IncomingHttpHeaders): string {
  const lines = ["HTTP/1.1 101 Switching Protocols", "Connection: Upgrade", "Upgrade: websocket"];
  for (const [name, value] of Object.entries(endToEnd(headers))) if (value !== undefined) lines.push(`${name}: ${value}`);
  return lines.join("\r\n") + "\r\n\r\n";
}

/** What `socket` says until it ends, which it is made to soon. */
function untilEnd(socket: Duplex): Promise<Buffer> {
  return new Promise((resolve) => {
    const heard: Buffer[] = [];
    const end = () => {
      clearTimeout(late);
      socket.destroy();
      resolve(Buffer.concat(heard));
    };
    const late = setTimeout(end, LEAVE_WAIT_MS);
    socket.on("data", (chunk: Buffer) => heard.push(chunk)).on("end", end).on("error", end).on("close", end).resume();
  });
}
