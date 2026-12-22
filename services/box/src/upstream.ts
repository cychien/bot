import { Agent as HttpAgent, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type RequestOptions } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { RuntimeScope } from "../../gateway/src/modelauth.ts";

export type Scope = RuntimeScope | "legacy";
export type Credential = (scope: Scope) => Promise<string | null>;
export type Target = { url: URL; scope: Scope };

const HOP = ["host", "connection", "keep-alive", "proxy-connection", "proxy-authorization", "transfer-encoding", "te", "trailer", "upgrade", "cookie", "set-cookie", "authorization", "x-api-key", "forwarded", "x-forwarded-host", "x-forwarded-proto", "x-bucky-credentials"];
const KEEP_ALIVE = { keepAlive: true, scheduling: "lifo", timeout: 5_000 } as const;

export function endToEnd(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const out = { ...headers };
  for (const name of HOP) delete out[name];
  return out;
}

/** The bridge's own connections to the gateway, so a sleep can end them and nothing else in this process. */
export class Upstream {
  private readonly http = new HttpAgent(KEEP_ALIVE);
  private readonly https = new HttpsAgent(KEEP_ALIVE);

  request(url: URL, options: RequestOptions, answered?: (response: IncomingMessage) => void) {
    return url.protocol === "https:"
      ? httpsRequest(url, { ...options, agent: this.https }, answered)
      : httpRequest(url, { ...options, agent: this.http }, answered);
  }

  disconnect(): void {
    this.http.destroy();
    this.https.destroy();
  }
}
