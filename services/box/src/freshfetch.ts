import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import type { ReadableStream as WebStream } from "node:stream/web";

/** A clock that jumps this far between two looks means the machine was frozen. */
const FROZEN_MS = 5_000;
const LOOK_MS = 50;

/** `fetch` on a connection of its own, for a machine that can be frozen at any moment. The built-in one shares a
 * connection: frozen with an answer on its way, it stays silent for minutes after the wake, and so does every later
 * request. Here only the request under way is lost, and it fails as soon as the machine wakes. Follows no redirect. */
export const freshFetch: typeof fetch = async (input, init) => {
  const { body: given, ...rest } = init ?? {};
  // A large part of a file goes out as it is: a Request would copy it twice.
  const whole = given instanceof Uint8Array ? given : null;
  const asked = new Request(input, whole ? rest : init);
  const body = whole ?? (asked.body && Buffer.from(await asked.arrayBuffer()));
  const { signal } = asked;
  signal.throwIfAborted();
  const url = new URL(asked.url);
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<Response>((resolve, reject) => {
    let answer: IncomingMessage | null = null;
    const request = send(url, { agent: false, method: asked.method, headers: Object.fromEntries(asked.headers) }, (message) => {
      answer = message;
      resolve(response(message));
    });
    const giveUp = (why: Error) => (answer ?? request).destroy(why);
    const aborted = () => giveUp(signal.reason);
    let looked = Date.now();
    const look = setInterval(() => {
      const now = Date.now();
      if (now - looked > FROZEN_MS) giveUp(new TypeError("The machine slept before the answer came"));
      looked = now;
    }, LOOK_MS);
    signal.addEventListener("abort", aborted, { once: true });
    request
      .on("error", (error: Error) => reject(error === signal.reason || error instanceof TypeError ? error : new TypeError("fetch failed", { cause: error })))
      .once("close", () => {
        clearInterval(look);
        signal.removeEventListener("abort", aborted);
      })
      .end(body ?? undefined);
  });
};

function response(message: IncomingMessage): Response {
  const headers = new Headers();
  for (let i = 0; i < message.rawHeaders.length; i += 2) headers.append(message.rawHeaders[i]!, message.rawHeaders[i + 1]!);
  const status = message.statusCode!;
  if (status !== 204 && status !== 205 && status !== 304) return new Response(Readable.toWeb(message) as WebStream<Uint8Array> as ReadableStream<Uint8Array>, { status, headers });
  message.resume();
  return new Response(null, { status, headers });
}
