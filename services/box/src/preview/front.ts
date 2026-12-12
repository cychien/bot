// The front proxy of a preview, inside the jail, on every request's path. It imports only node: modules, because the
// jail sees this folder and nothing else of the box.
import { Agent, createServer, request, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";

export const REVISION_HEADER = "x-preview-revision";
export const ROBOTS = "User-agent: *\nDisallow: /\n";
export const RETRY_AFTER_S = 2;
export const ACCEPT_POLL_MS = 250;

export interface FrontOptions {
  port: number;
  appPort: number;
  revision: string;
}

/** The platform passes the caller's Authorization through and says `http` for an HTTPS request (research.md). */
export function requestHeaders(incoming: IncomingHttpHeaders): OutgoingHttpHeaders {
  const { authorization: _, ...kept } = incoming;
  return { ...kept, "x-forwarded-proto": "https" };
}

export function responseHeaders(upstream: IncomingHttpHeaders, revision: string): OutgoingHttpHeaders {
  return { ...upstream, [REVISION_HEADER]: revision, "x-robots-tag": "noindex" };
}

export class Front {
  private readonly options: FrontOptions;
  private server: Server | null = null;
  private readonly agent = new Agent({ keepAlive: true });
  private readonly upgraded = new Set<Socket>();
  private closed = false;

  constructor(options: FrontOptions) {
    this.options = options;
  }

  /** Resolves once it listens, which is only once the app accepts a connection: until then the platform holds a
   * request for its own 60 s instead of getting a 503 from us. */
  async listen(host = "0.0.0.0"): Promise<number> {
    while (!this.closed && !(await accepts(this.options.appPort))) await new Promise((resolve) => setTimeout(resolve, ACCEPT_POLL_MS));
    const server = createServer((req, res) => this.forward(req, res));
    server.on("upgrade", (req, socket, head) => this.upgrade(req, socket as Socket, head));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(this.options.port, host, resolve));
    return (server.address() as AddressInfo).port;
  }

  close(): void {
    this.closed = true;
    this.server?.close();
    this.server?.closeAllConnections();
    for (const socket of this.upgraded) socket.destroy();
    this.agent.destroy();
  }

  private forward(req: IncomingMessage, res: ServerResponse): void {
    const { revision, appPort } = this.options;
    if (req.method === "GET" && req.url === "/robots.txt") {
      res.writeHead(200, responseHeaders({ "content-type": "text/plain" }, revision)).end(ROBOTS);
      return;
    }
    const upstream = request({ host: "127.0.0.1", port: appPort, method: req.method, path: req.url, headers: requestHeaders(req.headers), agent: this.agent });
    upstream.on("response", (answer) => {
      res.writeHead(answer.statusCode ?? 502, responseHeaders(answer.headers, revision));
      answer.pipe(res);
    });
    upstream.on("error", () => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(503, responseHeaders({ "retry-after": String(RETRY_AFTER_S), "content-type": "text/plain" }, revision)).end("The preview is starting.\n");
    });
    req.pipe(upstream);
  }

  private upgrade(req: IncomingMessage, client: Socket, head: Buffer): void {
    const app = connect(this.options.appPort, "127.0.0.1");
    this.upgraded.add(client).add(app);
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
    const added = `\r\n${REVISION_HEADER}: ${revision}\r\nx-robots-tag: noindex`;
    client.write(Buffer.concat([buffered.subarray(0, end), Buffer.from(added), buffered.subarray(end)]));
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
