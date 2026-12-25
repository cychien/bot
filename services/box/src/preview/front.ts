// The front proxy of a preview, inside the jail, on every request's path. It imports only node: modules, because the
// jail sees this folder and nothing else of the box.
import { Agent, createServer, request, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";

export const REVISION_HEADER = "x-preview-revision";
export const ROBOTS = "User-agent: *\nDisallow: /\n";
export const RETRY_AFTER_S = 2;
export const ACCEPT_POLL_MS = 250;
export const APP_WAIT_MS = 60_000;

export interface FrontOptions {
  port: number;
  appPort: number;
  revision: string;
  /** How long a request waits for the app to accept before it gets a 503. */
  appWaitMs?: number;
}

/** The platform passes the caller's Authorization through and says `http` for an HTTPS request (research.md). */
export function requestHeaders(incoming: IncomingHttpHeaders): OutgoingHttpHeaders {
  const { authorization: _, ...kept } = incoming;
  return { ...kept, "x-forwarded-proto": "https" };
}

export function responseHeaders(upstream: IncomingHttpHeaders, revision: string): OutgoingHttpHeaders {
  return { ...upstream, [REVISION_HEADER]: revision, "x-robots-tag": "noindex" };
}

/** A dev server's live reload. Its page shows a snapshot, which never changes, and its socket would keep the computer on
 * for as long as a tab shows it. Told no, the page goes on without. */
const LIVE_RELOAD = new Set(["vite-hmr", "vite-ping"]);

function liveReload(req: IncomingMessage): boolean {
  return LIVE_RELOAD.has(req.headers["sec-websocket-protocol"] ?? "");
}

const STAMPED = new RegExp(`^(?:${REVISION_HEADER}|x-robots-tag):`, "i");

export class Front {
  private readonly options: FrontOptions;
  private server: Server | null = null;
  private readonly agent = new Agent({ keepAlive: true });
  private readonly upgraded = new Set<Socket>();
  private appUp = false;

  constructor(options: FrontOptions) {
    this.options = options;
  }

  /** Binds before the app starts, so the app can never take the public port; a request then waits for the app. */
  async listen(host = "0.0.0.0"): Promise<number> {
    const server = createServer((req, res) => void this.forward(req, res));
    server.on("upgrade", (req, socket, head) => void this.upgrade(req, socket as Socket, head));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(this.options.port, host, resolve));
    return (server.address() as AddressInfo).port;
  }

  close(): void {
    this.server?.close();
    this.server?.closeAllConnections();
    for (const socket of this.upgraded) socket.destroy();
    this.agent.destroy();
  }

  private async appAccepts(): Promise<boolean> {
    const until = Date.now() + (this.options.appWaitMs ?? APP_WAIT_MS);
    while (!this.appUp) {
      this.appUp = await accepts(this.options.appPort);
      if (this.appUp || Date.now() >= until) break;
      await new Promise((resolve) => setTimeout(resolve, ACCEPT_POLL_MS));
    }
    return this.appUp;
  }

  private async forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { revision, appPort } = this.options;
    if (req.method === "GET" && req.url === "/robots.txt") {
      res.writeHead(200, responseHeaders({ "content-type": "text/plain" }, revision)).end(ROBOTS);
      return;
    }
    if (!(await this.appAccepts())) {
      res.writeHead(503, responseHeaders({ "retry-after": String(RETRY_AFTER_S), "content-type": "text/plain" }, revision)).end("The preview is starting.\n");
      return;
    }
    const upstream = request({ host: "127.0.0.1", port: appPort, method: req.method, path: req.url, headers: requestHeaders(req.headers), agent: this.agent });
    upstream.on("response", (answer) => {
      res.writeHead(answer.statusCode ?? 502, responseHeaders(answer.headers, revision));
      answer.pipe(res);
    });
    upstream.on("error", () => {
      this.appUp = false;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(503, responseHeaders({ "retry-after": String(RETRY_AFTER_S), "content-type": "text/plain" }, revision)).end("The preview is starting.\n");
    });
    req.pipe(upstream);
  }

  private async upgrade(req: IncomingMessage, client: Socket, head: Buffer): Promise<void> {
    if (liveReload(req)) return void client.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    this.upgraded.add(client);
    if (!(await this.appAccepts()) || client.destroyed) {
      client.destroy();
      return;
    }
    const app = connect(this.options.appPort, "127.0.0.1");
    this.upgraded.add(app);
    const drop = () => {
      client.destroy();
      app.destroy();
    };
    client.on("close", () => {
      this.upgraded.delete(client);
      app.destroy();
    });
    app.on("close", () => {
      this.upgraded.delete(app);
      client.destroy();
    });
    client.on("error", drop);
    app.on("error", drop);
    app.on("connect", () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [name, value] of Object.entries(requestHeaders(req.headers))) {
        for (const one of Array.isArray(value) ? value : [value]) if (one !== undefined) lines.push(`${name}: ${one}`);
      }
      app.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) app.write(head);
      relayHead(app, client, this.options.revision, drop);
    });
  }
}

/** The app's answer to an upgrade, with the two headers added to its head, then both sockets piped. */
function relayHead(app: Socket, client: Socket, revision: string, drop: () => void): void {
  let buffered = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    const end = buffered.indexOf("\r\n\r\n");
    if (end === -1) {
      if (buffered.length > 64 * 1024) drop();
      return;
    }
    app.off("data", onData);
    const lines = buffered.subarray(0, end).toString("latin1").split("\r\n").filter((line) => !STAMPED.test(line));
    lines.push(`${REVISION_HEADER}: ${revision}`, "x-robots-tag: noindex");
    client.write(Buffer.concat([Buffer.from(lines.join("\r\n"), "latin1"), buffered.subarray(end)]));
    app.pipe(client);
    client.pipe(app);
    app.on("end", () => client.end());
    client.on("end", () => app.end());
  };
  app.on("data", onData);
}

function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}
