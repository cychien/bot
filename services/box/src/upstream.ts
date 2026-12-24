import { Agent as HttpAgent, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type RequestOptions } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { SessionId } from "../../chat/src/wire.ts";
import type { RuntimeScope } from "../../gateway/src/modelauth.ts";
import { Unreached } from "./outage.ts";

export type Scope = RuntimeScope | "legacy";
export type Credential = (scope: Scope) => Promise<string | null>;
/** `session` is the one whose process asks; a terminal's CLI asks for none. */
export type Target = { url: URL; scope: Scope; session?: SessionId };

const HOP = ["host", "connection", "keep-alive", "proxy-connection", "proxy-authorization", "transfer-encoding", "te", "trailer", "upgrade", "cookie", "set-cookie", "authorization", "x-api-key", "forwarded", "x-forwarded-host", "x-forwarded-proto", "x-bucky-credentials"];
const KEEP_ALIVE = { keepAlive: true, scheduling: "lifo", timeout: 5_000 } as const;
/** The system tries a connection the network swallowed again only after longer and longer waits. */
const CONNECT_MS = 5_000;

export function endToEnd(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const out = { ...headers };
  for (const name of HOP) delete out[name];
  return out;
}

/** What tells one turn or one dial from another, and the placeholder the box puts its own credential in place of. Every
 * other header says who asks, and for which conversation. */
const PASSING = new Set(["authorization", "sec-websocket-key", "traceparent", "tracestate", "x-codex-turn-metadata"]);

/** The same for two requests that ask for the same thing. */
export function identity(target: Target, headers: IncomingHttpHeaders): string {
  const lasting = Object.entries(headers).filter(([name]) => !PASSING.has(name)).sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify([target.url.href, lasting]);
}

/** The bridge's own connections to the gateway, so a sleep can end them and nothing else in this process. */
export class Upstream {
  private readonly http = new HttpAgent(KEEP_ALIVE);
  private readonly https = new HttpsAgent(KEEP_ALIVE);

  request(url: URL, options: RequestOptions, answered?: (response: IncomingMessage) => void) {
    const secure = url.protocol === "https:";
    const request = secure
      ? httpsRequest(url, { ...options, agent: this.https }, answered)
      : httpRequest(url, { ...options, agent: this.http }, answered);
    const connecting = setTimeout(() => request.destroy(new Unreached("The gateway did not take the connection", Date.now() - CONNECT_MS)), CONNECT_MS);
    const connected = () => clearTimeout(connecting);
    request.once("close", connected).once("socket", (socket) => {
      if (socket.connecting) socket.once(secure ? "secureConnect" : "connect", connected);
      else connected();
    });
    return request;
  }

  disconnect(): void {
    this.http.destroy();
    this.https.destroy();
  }
}
