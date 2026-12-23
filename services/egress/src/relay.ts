// Bucky's egress relay: chatgpt.com refuses Cloudflare Workers egress, so the gateway hands a finished, already
// authorized request to this small service on Fly, which forwards it to its one fixed upstream and streams the answer
// back, WebSocket upgrades included. Only the gateway can use it: every request is signed with the shared secret for
// RELAY_SKEW_MS. It stores nothing, never follows a redirect, and holds the socket of a machine that sleeps (lines.ts).
import { createHmac, timingSafeEqual } from "node:crypto";
import { type ClientRequest, type IncomingMessage, type Server, type ServerResponse, createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import { type LineTiming, Lines, TICKET } from "./lines.ts";

export const RELAY_SKEW_MS = 30_000;
export const UPSTREAM = "https://chatgpt.com";
const ASK_AGAIN_MS = 700;

const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade", "host"]);
const STAMPED = /^(?:x-relay-|x-bucky-|fly-|x-forwarded-|cf-|via$|cdn-loop$)/;

export interface RelayTiming {
  event: "egress.response";
  relay_id: string;
  transport: "http" | "websocket";
  connected_ms: number | null;
  first_response_ms: number;
  /** How often a WebSocket was asked for: never when one left here was taken up. */
  asks: number;
}

export interface RelayOptions {
  timing?: (value: RelayTiming | LineTiming) => void;
  secret: string;
  /** This machine's name at Fly, so that a ticket finds its way back to it. */
  instance?: string;
  upstream?: string;
  now?: () => number;
}

export function mac(secret: string, at: string, method: string, pathAndQuery: string): string {
  return createHmac("sha256", secret).update(`${at}\n${method}\n${pathAndQuery}`).digest("base64url");
}

/** Why a request is refused, or null when the gateway signed it within the skew. */
export function refusal(request: IncomingMessage, secret: string, now: number): string | null {
  const at = String(request.headers["x-relay-at"] ?? "");
  const given = String(request.headers["x-relay-mac"] ?? "");
  const time = Number(at);
  if (!/^\d{1,16}$/.test(at) || Math.abs(now - time) > RELAY_SKEW_MS) return "stale or missing x-relay-at";
  const expected = Buffer.from(mac(secret, at, request.method ?? "", request.url ?? ""));
  const actual = Buffer.from(given);
  return expected.length === actual.length && timingSafeEqual(expected, actual) ? null : "bad x-relay-mac";
}

/** The headers the upstream gets: the gateway's, less the relay's own, hop-by-hop ones, the client's host, and what
 * Cloudflare stamped on the way in, since chatgpt.com refuses a request that `cf-worker` marks as a Worker's. */
export function forwardedHeaders(headers: IncomingMessage["headers"], upstreamHost: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP.has(name) || STAMPED.test(name)) continue;
    out[name] = value;
  }
  out.host = upstreamHost;
  return out;
}

function answer(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message } }));
}

interface Reply {
  response: IncomingMessage;
  /** Null when the upstream did not accept the upgrade. */
  tunnel: { socket: Duplex; early: Buffer } | null;
}

/** The first upgrade the upstream accepts. It takes most within 0.5 s and some only after several, so past ASK_AGAIN_MS,
 * or once the first fails, it is asked again. Nothing was said on the one left over. */
function soonest(ask: () => ClientRequest): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const asked = new Set<ClientRequest>();
    const open = () => {
      const request = ask();
      asked.add(request);
      const settle = (reply: Reply) => {
        clearTimeout(late);
        asked.delete(request);
        for (const other of asked) other.destroy();
        resolve(reply);
      };
      const failed = (give: () => void) => {
        asked.delete(request);
        if (again) again();
        else if (asked.size === 0) give();
      };
      request.on("upgrade", (response, socket, early) => settle({ response, tunnel: { socket, early } }));
      request.on("response", (response) => {
        if (response.statusCode! < 500) return settle({ response, tunnel: null });
        failed(() => resolve({ response, tunnel: null }));
      });
      request.on("error", (error) => failed(() => reject(error)));
      request.end();
    };
    let again: (() => void) | null = () => {
      again = null;
      clearTimeout(late);
      open();
    };
    const late = setTimeout(() => again?.(), ASK_AGAIN_MS);
    open();
  });
}

function headOf(response: IncomingMessage, connection: string[]): string {
  const lines = [`HTTP/1.1 ${response.statusCode} ${response.statusMessage}`];
  for (const [name, value] of Object.entries(response.headers)) {
    if (value !== undefined && !HOP.has(name)) for (const one of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${one}`);
  }
  return [...lines, ...connection].join("\r\n") + "\r\n\r\n";
}

export function relay(options: RelayOptions): Server {
  const upstream = new URL(options.upstream ?? UPSTREAM);
  const secure = upstream.protocol === "https:";
  const port = Number(upstream.port) || (secure ? 443 : 80);
  const now = options.now ?? Date.now;
  const send = secure ? httpsRequest : httpRequest;

  const observe = (request: IncomingMessage, transport: RelayTiming["transport"]) => {
    const id = request.headers["x-relay-id"];
    if (!options.timing || typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) return;
    const started = performance.now();
    let connected: number | null = null;
    let asks = 0;
    const elapsed = () => Math.round(performance.now() - started);
    return {
      asked() { asks++; },
      connected() { connected ??= elapsed(); },
      responded() {
        const first = elapsed();
        setImmediate(() => options.timing?.({ event: "egress.response", relay_id: id, transport, connected_ms: connected, first_response_ms: first, asks }));
      },
    };
  };

  const server = createServer((request, response) => {
    if (request.url === "/healthz" && request.method === "GET") {
      response.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
      return;
    }
    const refused = refusal(request, options.secret, now());
    if (refused) {
      response.setHeader("x-relay-error", "authentication");
      return answer(response, 401, refused);
    }
    const timing = observe(request, "http");
    const outgoing = send(
      { host: upstream.hostname, port, method: request.method, path: request.url, headers: forwardedHeaders(request.headers, upstream.host), servername: upstream.hostname },
      (incoming) => {
        timing?.responded();
        const status = incoming.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          incoming.resume();
          return answer(response, 502, "The upstream answered with a redirect, which is never followed.");
        }
        const headers: Record<string, string | string[]> = {};
        for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined && !HOP.has(name)) headers[name] = value;
        response.writeHead(status, headers);
        incoming.pipe(response);
      },
    );
    timing?.asked();
    if (timing) outgoing.once("socket", (socket) => {
      if (socket.connecting) socket.once(secure ? "secureConnect" : "connect", timing.connected);
    });
    outgoing.on("error", () => {
      if (!response.headersSent) answer(response, 502, "The upstream did not answer.");
      else response.destroy();
    });
    request.pipe(outgoing);
  });

  const lines = new Lines(options.instance ?? "local", (value) => options.timing?.(value));
  const clients = new Set<Duplex>();
  server.on("close", () => {
    for (const client of clients) client.destroy();
    lines.end();
  });

  server.on("upgrade", async (request: IncomingMessage, client: Duplex, head: Buffer) => {
    const refused = refusal(request, options.secret, now());
    if (refused) {
      client.end(`HTTP/1.1 401 Unauthorized\r\nx-relay-error: authentication\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\n${refused}\n`);
      return;
    }
    const timing = observe(request, "websocket");
    const gone = new AbortController();
    clients.add(client);
    client.on("error", () => client.destroy()).on("close", () => {
      clients.delete(client);
      gone.abort();
    });
    if (head.length) client.unshift(head);
    const headers = { ...forwardedHeaders(request.headers, upstream.host), connection: "Upgrade", upgrade: request.headers.upgrade ?? "websocket" };
    const ask = () => {
      const outgoing = send({ host: upstream.hostname, port, method: request.method, path: request.url, headers, servername: upstream.hostname, agent: false, signal: gone.signal });
      timing?.asked();
      if (timing) outgoing.once("socket", (socket) => socket.once(secure ? "secureConnect" : "connect", timing.connected));
      return outgoing;
    };
    try {
      const left = await lines.takeUp(request);
      if (left) {
        if (client.destroyed) return lines.keep(left);
        timing?.responded();
        client.write(left.greeting(String(request.headers["sec-websocket-key"])));
        return left.attach(client);
      }
      const { response, tunnel } = await soonest(ask);
      timing?.responded();
      if (!tunnel) {
        // Kept alive, it would carry the gateway's next request to the upstream as it is, unread.
        client.write(headOf(response, ["connection: close"]));
        response.on("error", () => client.destroy()).pipe(client);
        return;
      }
      if (client.destroyed) return void tunnel.socket.destroy();
      if (tunnel.early.length) tunnel.socket.unshift(tunnel.early);
      const line = lines.start(request, response, tunnel.socket);
      client.write(headOf(response, ["connection: Upgrade", `upgrade: ${response.headers.upgrade ?? "websocket"}`, ...(line.ticket ? [`${TICKET}: ${line.ticket}`] : [])]));
      line.attach(client);
    } catch {
      client.destroy();
    }
  });

  return server;
}
