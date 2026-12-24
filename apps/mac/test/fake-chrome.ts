import { once } from "node:events";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type WebSocket, WebSocketServer } from "ws";

interface Said {
  path: string;
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

export interface Target {
  targetId: string;
  type: string;
  url: string;
}

/** A Chrome's debugging port: what it was asked, and what it tells. */
export class FakeChrome {
  readonly said: Said[] = [];
  readonly targets: Target[];
  /** What it answers to a method, where that matters. */
  answers: Record<string, object> = {};
  private readonly server: Server;
  private readonly sockets: WebSocketServer;
  private readonly connected: { path: string; socket: WebSocket }[] = [];

  constructor(targets: Target[] = []) {
    this.targets = targets;
    this.server = createServer(({ url }, response) => {
      const address = `ws://127.0.0.1:${this.port}/devtools`;
      const pages = this.targets.map(({ targetId, ...target }) => ({ id: targetId, ...target, webSocketDebuggerUrl: `${address}/page/${targetId}` }));
      response.end(JSON.stringify(url === "/json/list" ? pages : { Browser: "Chrome/1", webSocketDebuggerUrl: `${address}/browser/b` }));
    });
    this.sockets = new WebSocketServer({ server: this.server });
    this.sockets.on("connection", (socket, { url }) => {
      this.connected.push({ path: url!, socket });
      socket.on("message", (data) => this.take(url!, socket, JSON.parse(String(data)) as Said));
    });
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  async listen(port = 0): Promise<this> {
    await once(this.server.listen(port, "127.0.0.1"), "listening");
    return this;
  }

  close(): void {
    for (const { socket } of this.connected) socket.terminate();
    this.server.closeAllConnections();
    this.server.close();
  }

  /** Says it to everybody who is connected. */
  tell(method: string, params: object, sessionId?: string): void {
    for (const { socket } of this.connected) socket.send(JSON.stringify({ method, params, sessionId }));
  }

  become(target: Target): void {
    const at = this.targets.findIndex(({ targetId }) => targetId === target.targetId);
    if (at < 0) this.targets.push(target);
    else this.targets[at] = target;
    this.tell(at < 0 ? "Target.targetCreated" : "Target.targetInfoChanged", { targetInfo: target });
  }

  private take(path: string, socket: WebSocket, said: Omit<Said, "path">): void {
    const { id, method, params, sessionId } = said;
    this.said.push({ path, ...said });
    const say = (message: object) => socket.send(JSON.stringify(message));
    if (method === "Target.setDiscoverTargets") for (const targetInfo of this.targets) say({ method: "Target.targetCreated", params: { targetInfo } });
    const target = this.targets.find(({ targetId }) => targetId === params?.targetId);
    if (method === "Target.attachToTarget") say({ method: "Target.attachedToTarget", params: { sessionId: `S${target!.targetId}`, targetInfo: target, waitingForDebugger: false } });
    const result = this.answers[method] ?? { "Target.getTargets": { targetInfos: this.targets }, "Target.getTargetInfo": { targetInfo: target }, "Target.attachToTarget": { sessionId: `S${params?.targetId as string}` } }[method] ?? {};
    say({ id, result, sessionId });
  }
}
