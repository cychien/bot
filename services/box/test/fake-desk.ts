// A stand-in for chat's Desk, for the box's specs: it accepts a box's WebSocket under the bot token, records every
// frame it receives, acks durable ones (unless told not to), and lets a spec send frames, drop the link, and wait for
// what it expects.
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { type BoxFrame, type DeskFrame, parseBoxFrame } from "../../chat/src/wire.ts";

export class FakeDesk {
  readonly frames: BoxFrame[] = [];
  connections = 0;
  ack = true;
  onHello: (desk: FakeDesk) => void = () => {};
  private readonly server: WebSocketServer;
  private socket: WebSocket | null = null;
  private waiters: (() => void)[] = [];

  private constructor(server: WebSocketServer, token: string) {
    this.server = server;
    server.on("connection", (socket, request) => {
      if (request.headers.authorization !== `Bearer ${token}`) {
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
        if (frame.t === "hello") {
          this.send({ t: "welcome", limitedUntil: null });
          this.onHello(this);
        }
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
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/v1/box/connect" });
    await once(server, "listening");
    return new FakeDesk(server, token);
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1/box/connect`;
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
    await once(this.server, "close").catch(() => undefined);
  }
}
