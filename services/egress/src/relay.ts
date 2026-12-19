// Bucky's egress relay: chatgpt.com refuses Cloudflare Workers egress, so the gateway hands a finished, already
// authorized request to this small service on Fly, which forwards it to its one fixed upstream and streams the answer
// back, WebSocket upgrades included. Only the gateway can use it: every request is signed with the shared secret for
// RELAY_SKEW_MS. It stores nothing and never follows a redirect.
import { createHmac, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { connect as tlsConnect } from "node:tls";
import { connect as netConnect, type Socket } from "node:net";
import type { Duplex } from "node:stream";

export const RELAY_SKEW_MS = 30_000;
export const UPSTREAM = "https://chatgpt.com";

const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade", "host"]);
const STAMPED = /^(?:x-relay-|fly-|x-forwarded-|cf-|via$|cdn-loop$)/;

export interface RelayOptions {
  secret: string;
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

export function relay(options: RelayOptions): Server {
  const upstream = new URL(options.upstream ?? UPSTREAM);
  const secure = upstream.protocol === "https:";
  const port = Number(upstream.port) || (secure ? 443 : 80);
  const now = options.now ?? Date.now;

  const server = createServer((request, response) => {
    if (request.url === "/healthz" && request.method === "GET") {
      response.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
      return;
    }
    const refused = refusal(request, options.secret, now());
    if (refused) return answer(response, 401, refused);
    const send = secure ? httpsRequest : httpRequest;
    const outgoing = send(
      { host: upstream.hostname, port, method: request.method, path: request.url, headers: forwardedHeaders(request.headers, upstream.host), servername: upstream.hostname },
      (incoming) => {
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
    outgoing.on("error", () => {
      if (!response.headersSent) answer(response, 502, "The upstream did not answer.");
      else response.destroy();
    });
    request.pipe(outgoing);
  });

  const tunnels = new Set<() => void>();
  server.on("close", () => {
    for (const close of tunnels) close();
  });

  server.on("upgrade", (request: IncomingMessage, client: Duplex, head: Buffer) => {
    const refused = refusal(request, options.secret, now());
    if (refused) {
      client.end(`HTTP/1.1 401 Unauthorized\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\n${refused}\n`);
      return;
    }
    const target: Socket = secure ? tlsConnect({ host: upstream.hostname, port, servername: upstream.hostname }) : netConnect({ host: upstream.hostname, port });
    target.once(secure ? "secureConnect" : "connect", () => {
      const lines = [`${request.method} ${request.url} HTTP/1.1`];
      for (const [name, value] of Object.entries(forwardedHeaders(request.headers, upstream.host))) {
        for (const one of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${one}`);
      }
      lines.push("connection: Upgrade", `upgrade: ${request.headers.upgrade ?? "websocket"}`);
      target.write(lines.join("\r\n") + "\r\n\r\n");
      if (head.length) target.write(head);
      target.pipe(client);
      client.pipe(target);
    });
    const close = () => {
      tunnels.delete(close);
      target.destroy();
      client.destroy();
    };
    tunnels.add(close);
    target.on("error", close);
    client.on("error", close);
    target.on("close", close);
    client.on("close", close);
  });

  return server;
}
