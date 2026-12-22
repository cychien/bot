// A stand-in for chat's Desk, for the box's specs: it accepts a box's WebSocket under the bot token, records every
// frame it receives, acks durable ones (unless told not to), and lets a spec send frames, drop the link, and wait for
// what it expects.
import { once } from "node:events";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { type BoxFrame, type DeskFrame, UPDATE_CLOSE, parseBoxFrame } from "../../chat/src/wire.ts";

export class FakeDesk {
  readonly frames: BoxFrame[] = [];
  /** Attachments it serves at /v1/box/attachments/<key> under the bot token, as the chat Worker does. */
  readonly files = new Map<string, Buffer>();
  connections = 0;
  ack = true;
  /** The bot token it takes; one that ran out is refused. */
  token: string;
  /** What its welcome names: `["pool"]` for a Desk whose machine the gateway's pool holds. */
  caps: string[] | null = null;
  /** The turns its welcome names as open on this machine. */
  open: string[] | null = null;
  onHello: (desk: FakeDesk) => void = () => {};
  /** How long its welcome takes: a round trip, on a real network. */
  welcomeMs = 0;
  /** Set for a Desk that did not ask for the machine: it closes a hello that says `resumed` once this resolves. */
  refusal: Promise<void> | null = null;
  private readonly server: WebSocketServer;
  private readonly http: Server;
  private socket: WebSocket | null = null;
  private waiters: (() => void)[] = [];

  private constructor(http: Server, server: WebSocketServer, token: string) {
    this.http = http;
    this.server = server;
    this.token = token;
    http.on("request", (request, response) => {
      const key = decodeURIComponent((request.url ?? "").replace(/^\/v1\/box\/attachments\//, ""));
      const file = this.files.get(key);
      if (request.headers.authorization !== `Bearer ${this.token}`) response.writeHead(401).end();
      else if (!file) response.writeHead(404).end();
      else response.writeHead(200).end(file);
    });
    server.on("connection", (socket, request) => {
      if (request.headers.authorization !== `Bearer ${this.token}`) {
        socket.close(4401, "unauthorized");
        return;
      }
      this.connections += 1;
      this.socket = socket;
      socket.on("message", (data) => {
        const text = String(data);
        if (text === "ping") return socket.send("pong");
        const frame = parseBoxFrame(text);
        if (!frame) throw new Error(`the box sent a frame the wire does not parse: ${text}`);
        this.frames.push(frame);
        if (frame.t === "retire") socket.close(UPDATE_CLOSE, "runtime update");
        if (frame.t === "hello" && frame.resumed && this.refusal) void this.refusal.then(() => socket.close(1000, "sleeping"));
        else if (frame.t === "hello" && this.welcomeMs) setTimeout(() => this.connected && this.welcome(), this.welcomeMs);
        else if (frame.t === "hello") this.welcome();
        if ("seq" in frame && this.ack) this.send({ t: "ack", seq: frame.seq });
        for (const wake of this.waiters.splice(0)) wake();
      });
      socket.on("close", () => {
        if (this.socket === socket) this.socket = null;
        for (const wake of this.waiters.splice(0)) wake();
      });
    });
  }

  static async start(token: string): Promise<FakeDesk> {
    const http = createServer();
    const server = new WebSocketServer({ server: http, path: "/v1/box/connect" });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    return new FakeDesk(http, server, token);
  }

  private welcome(): void {
    this.send({ t: "welcome", limitedUntil: null, ...(this.caps ? { caps: this.caps } : {}), ...(this.open ? { open: this.open } : {}) });
    this.onHello(this);
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.http.address() as AddressInfo).port}/v1/box/connect`;
  }

  get connected(): boolean {
    return this.socket !== null;
  }

  send(frame: DeskFrame): void {
    if (!this.socket) throw new Error("no box is connected");
    this.socket.send(JSON.stringify(frame));
  }

  /** Cut the link without a close handshake, as a network drop does. */
  drop(): void {
    this.socket?.terminate();
    this.socket = null;
  }

  sleep(): void {
    this.socket?.close(1000, "sleeping");
  }

  /** A sleep whose close handshake is still under way until `finish` runs, as it is for a round trip on a real network. */
  sleepSlowly(): { finish: () => void } {
    const { _socket: tcp } = this.socket as unknown as { _socket: import("node:net").Socket };
    tcp.pause();
    this.sleep();
    return { finish: () => tcp.resume() };
  }

  /** Frames about one turn, each durable one once however often it was resent. */
  of(turn: string): BoxFrame[] {
    const seen = new Set<number>();
    return this.frames.filter((f) => {
      if (!("turn" in f) || f.turn !== turn) return false;
      if (!("seq" in f)) return true;
      if (seen.has(f.seq)) return false;
      seen.add(f.seq);
      return true;
    });
  }

  finished(turn: string): Extract<BoxFrame, { t: "finished" }> | undefined {
    return this.frames.find((f): f is Extract<BoxFrame, { t: "finished" }> => f.t === "finished" && f.turn === turn);
  }

  async until(what: string, test: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!test()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; frames: ${JSON.stringify(this.frames)}`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  }

  async close(): Promise<void> {
    for (const client of this.server.clients) client.terminate();
    this.server.close();
    this.http.closeAllConnections();
    await new Promise((resolve) => this.http.close(resolve));
  }
}
