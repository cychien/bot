// The WebSockets to the upstream, which can outlive the gateway's end of them. The model answers sooner on one that has
// the conversation, and a machine that sleeps cannot hold it. So the machine leaves it here with the close code LEAVE,
// and takes it up when it wakes with the ticket it got at the opening. Only one whose messages each stand alone can
// change hands: neither side may compress a message with what it remembers of those before it.
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { CLOSE, Frames, PING, PONG, closing, control } from "./frames.ts";

export const TICKET = "x-bucky-line";
export const LEAVE = 4100;
const ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** The upstream ends a socket 60 minutes after its opening. */
const LIFE_MS = 55 * 60_000;
const ANSWER_MS = 1_000;
const MOST = 500;
const MOST_OF_ONE = 20;
const UNHEARD_BYTES = 64 * 1024;

export interface LineTiming {
  event: "egress.left";
  /** How long nobody had it. */
  ms: number;
  end: "taken up" | "closed" | "too old" | "too many";
}

/** Whose it is: the account and the path the gateway asked for. */
function ownerOf(request: IncomingMessage): string {
  return `${request.headers["chatgpt-account-id"]} ${request.url}`;
}

function standsAlone(extensions: string | undefined): boolean {
  return !extensions || (extensions.includes("server_no_context_takeover") && extensions.includes("client_no_context_takeover"));
}

function pass(from: Duplex, to: Duplex, bytes: Buffer): void {
  if (to.write(bytes)) return;
  from.pause();
  to.once("drain", () => from.resume());
}

class Line {
  readonly ticket: string | null;
  readonly owner: string;
  readonly openedAt = Date.now();
  leftAt = 0;
  private readonly upstream: Duplex;
  private readonly extensions: string | undefined;
  private readonly left: (line: Line) => void;
  private readonly down = new Frames();
  private client: Duplex | null = null;
  private unheard: Buffer[] = [];
  private answered: ((word: Buffer) => void) | null = null;

  constructor(upstream: Duplex, owner: string, extensions: string | undefined, instance: string, left: (line: Line) => void) {
    this.upstream = upstream;
    this.owner = owner;
    this.extensions = extensions;
    this.left = left;
    this.ticket = standsAlone(extensions) ? `${instance}.${randomBytes(24).toString("base64url")}` : null;
    upstream.on("data", this.hear).on("end", () => this.client?.end()).on("error", this.end).on("close", this.end);
  }

  attach(client: Duplex): void {
    this.client = client;
    for (const bytes of this.unheard.splice(0)) client.write(bytes);
    const up = new Frames();
    const has = (act: () => void) => () => void (this.client === client && act());
    client.on("end", has(() => this.upstream.end())).on("error", has(this.end)).on("close", has(this.end)).on("data", (chunk: Buffer) => {
      for (const { bytes, control: said } of up.read(chunk)) {
        if (this.client !== client) return;
        const leaves = this.ticket && said?.opcode === CLOSE && said.payload.length >= 2 && said.payload.readUInt16BE(0) === LEAVE;
        if (!leaves) pass(client, this.upstream, bytes);
        else if (this.down.between) this.leave(client);
        else this.end();
      }
    });
  }

  /** The answer to an upgrade that takes this line up. */
  greeting(key: string): string {
    const accept = createHash("sha1").update(key + ACCEPT_GUID).digest("base64");
    return ["HTTP/1.1 101 Switching Protocols", "connection: Upgrade", "upgrade: websocket", `sec-websocket-accept: ${accept}`,
      ...(this.extensions ? [`sec-websocket-extensions: ${this.extensions}`] : []), `${TICKET}: ${this.ticket}`].join("\r\n") + "\r\n\r\n";
  }

  /** Whether the upstream is still there. */
  answers(): Promise<boolean> {
    const word = randomBytes(8);
    return new Promise((resolve) => {
      const settle = (answered: boolean) => {
        clearTimeout(silent);
        this.upstream.off("close", closed);
        this.answered = null;
        resolve(answered);
      };
      const closed = () => settle(false);
      const silent = setTimeout(closed, ANSWER_MS);
      this.answered = (heard) => void (heard.equals(word) && settle(true));
      this.upstream.on("close", closed).write(control(PING, word, "client"));
    });
  }

  readonly end = (): void => {
    const { client } = this;
    this.upstream.destroy();
    if (client?.writableEnded && !client.writableFinished) client.once("finish", () => client.destroy());
    else client?.destroy();
  };

  private readonly hear = (chunk: Buffer): void => {
    const pieces = this.down.read(chunk);
    if (this.client) return pass(this.upstream, this.client, chunk);
    for (const { bytes, control: said } of pieces) {
      if (said?.opcode === PING) this.upstream.write(control(PONG, said.payload, "client"));
      else if (said?.opcode === PONG) this.answered?.(said.payload);
      else if (said?.opcode === CLOSE) return this.end();
      else this.unheard.push(bytes);
    }
    if (this.unheard.reduce((size, bytes) => size + bytes.length, 0) > UNHEARD_BYTES) this.end();
  };

  private leave(client: Duplex): void {
    this.client = null;
    this.leftAt = Date.now();
    client.end(control(CLOSE, closing(LEAVE), "server"));
    this.upstream.resume();
    this.left(this);
  }
}

export class Lines {
  private readonly open = new Set<Line>();
  /** Those nobody has, the longest left first. */
  private readonly left = new Map<string, { line: Line; expiry: NodeJS.Timeout }>();
  private readonly instance: string;
  private readonly timing: (value: LineTiming) => void;

  constructor(instance: string, timing: (value: LineTiming) => void) {
    this.instance = instance;
    this.timing = timing;
  }

  start(request: IncomingMessage, response: IncomingMessage, upstream: Duplex): Line {
    const line = new Line(upstream, ownerOf(request), response.headers["sec-websocket-extensions"], this.instance, this.keep);
    this.open.add(line);
    upstream.on("close", () => {
      this.open.delete(line);
      this.release(line, "closed");
    });
    return line;
  }

  /** The line `request` has the ticket for, if it was left here and the upstream still answers on it. */
  async takeUp(request: IncomingMessage): Promise<Line | null> {
    const line = this.left.get(String(request.headers[TICKET]))?.line;
    if (!line || line.owner !== ownerOf(request) || !this.release(line, "taken up")) return null;
    if (await line.answers()) return line;
    line.end();
    return null;
  }

  readonly keep = (line: Line): void => {
    const expiry = setTimeout(() => this.drop(line, "too old"), line.openedAt + LIFE_MS - Date.now()).unref();
    this.left.set(line.ticket!, { line, expiry });
    const others = [...this.left.values()].map((held) => held.line);
    const own = others.filter((other) => other.owner === line.owner);
    if (own.length > MOST_OF_ONE) this.drop(own[0]!, "too many");
    else if (others.length > MOST) this.drop(others[0]!, "too many");
  };

  end(): void {
    for (const line of [...this.open]) line.end();
  }

  private drop(line: Line, end: LineTiming["end"]): void {
    if (this.release(line, end)) line.end();
  }

  private release(line: Line, end: LineTiming["end"]): boolean {
    const held = line.ticket ? this.left.get(line.ticket) : undefined;
    if (!held) return false;
    clearTimeout(held.expiry);
    this.left.delete(line.ticket!);
    this.timing({ event: "egress.left", ms: Date.now() - line.leftAt, end });
    return true;
  }
}
