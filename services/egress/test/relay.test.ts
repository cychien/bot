import assert from "node:assert/strict";
import { once } from "node:events";
import { type IncomingMessage, type Server, createServer, request } from "node:http";
import { type AddressInfo, type Socket, connect } from "node:net";
import type { Duplex } from "node:stream";
import { after, before, beforeEach, test } from "node:test";
import { CLOSE, Frames, PING, closing, control } from "../src/frames.ts";
import { LEAVE, type LineTiming, TICKET } from "../src/lines.ts";
import { type RelayTiming, mac, relay } from "../src/relay.ts";

const SECRET = "s".repeat(40);
const timings: RelayTiming[] = [];
let left: LineTiming[] = [];
let upstream: Server;
let server: Server;
let base: string;
const tunnels: Duplex[] = [];
let seen: { method: string; url: string; headers: IncomingMessage["headers"]; body: string }[] = [];

/** A short message, as the end it comes from sends it. */
const message = (text: string, from: "client" | "server") =>
  Buffer.concat([Buffer.from([0x81, (from === "client" ? 0x80 : 0) | text.length]), Buffer.alloc(from === "client" ? 4 : 0), Buffer.from(text)]);
let extensions: string | null = null;

const agree = (socket: Duplex, ask: number) => {
  socket.write(["HTTP/1.1 101 Switching Protocols", "upgrade: websocket", "connection: Upgrade", ...(extensions ? [`sec-websocket-extensions: ${extensions}`] : [])].join("\r\n") + "\r\n\r\n");
  const said = new Frames();
  socket.on("data", (chunk) => {
    for (const { bytes, control: word } of said.read(chunk)) {
      if (!word) socket.write(message(`echo:${ask}:${bytes.subarray(6)}`, "server"));
      else if (word.opcode === PING) socket.write(control(0x0a, word.payload, "server"));
    }
  });
};
const refuse = (socket: Duplex) => void socket.write("HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/plain\r\ncontent-length: 4\r\n\r\nbusy");
let accept: (socket: Duplex, ask: number) => void = agree;

function listen(s: Server): Promise<number> {
  return new Promise((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port)));
}

before(async () => {
  upstream = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      if (req.url === "/redirect") return res.writeHead(302, { location: "https://evil.example/" }).end();
      res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "identity" });
      res.write("data: one\n\n");
      setTimeout(() => res.end("data: two\n\n"), 20);
    });
  });
  upstream.on("upgrade", (req, socket) => {
    tunnels.push(socket.on("error", () => {}).on("end", () => socket.destroy()).resume());
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: "" });
    accept(socket, seen.length);
  });
  const up = await listen(upstream);
  server = relay({ timing: (sample) => void (sample.event === "egress.left" ? left.push(sample) : timings.push(sample)), instance: "m1", secret: SECRET, upstream: `http://127.0.0.1:${up}` });
  base = `http://127.0.0.1:${await listen(server)}`;
});

beforeEach(() => {
  seen = [];
  left = [];
  extensions = null;
  accept = agree;
});

after(() => {
  for (const socket of tunnels) socket.destroy();
  for (const s of [server, upstream]) {
    s.closeAllConnections();
    s.close();
  }
});

function signed(method: string, path: string, at = Date.now()): Record<string, string> {
  return { "x-relay-id": "31cfcae9-1abd-4f50-a34b-3d94e809ce71", "x-relay-at": String(at), "x-relay-mac": mac(SECRET, String(at), method, path) };
}

async function upgrade(path: string, headers: Record<string, string> = {}): Promise<[IncomingMessage, Socket]> {
  const asked = request(base + path, { agent: false, headers: { ...signed("GET", path), connection: "Upgrade", upgrade: "websocket", authorization: "Bearer at", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "chatgpt-account-id": "acct", ...headers } });
  asked.end();
  const [response, socket, early] = (await once(asked, "upgrade")) as [IncomingMessage, Socket, Buffer];
  if (early.length) socket.unshift(early);
  return [response, socket];
}

async function say(socket: Duplex, text: string): Promise<string> {
  const heard = once(socket, "data", { signal: AbortSignal.timeout(1_000) });
  socket.write(message(text, "client"));
  return String((await heard)[0].subarray(2));
}

/** Leaves the line with the relay, as a machine about to sleep does. */
async function leave(socket: Duplex): Promise<Buffer> {
  const heard: Buffer[] = [];
  socket.on("data", (chunk) => heard.push(chunk));
  socket.write(control(CLOSE, closing(LEAVE), "client"));
  await once(socket, "end", { signal: AbortSignal.timeout(1_000) });
  socket.end();
  return Buffer.concat(heard);
}

const SOCKETS = "/backend-api/codex/responses";
const ticketOf = (response: IncomingMessage) => String(response.headers[TICKET]);
const until = async (check: () => boolean) => {
  for (const deadline = Date.now() + 1_000; !check() && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check());
};

async function send(method: string, path: string, headers: Record<string, string>, body?: string) {
  const response = await fetch(base + path, { method, headers, body, redirect: "manual" });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

test("forwards a signed request to its one upstream, streamed, without the relay's own headers or Cloudflare's", async () => {
  const path = "/backend-api/codex/responses?stream=1";
  const stamped = { "cf-worker": "hirebucky.com", "cf-connecting-ip": "203.0.113.9", "cdn-loop": "cloudflare; loops=1", via: "1.1 fly.io", "x-forwarded-for": "203.0.113.9" };
  const answer = await send("POST", path, { ...signed("POST", path), ...stamped, authorization: "Bearer at", "chatgpt-account-id": "acct", "content-type": "application/json" }, '{"x":1}');
  assert.equal(answer.status, 200);
  assert.equal(answer.text, "data: one\n\ndata: two\n\n");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, path);
  assert.equal(seen[0].body, '{"x":1}');
  assert.equal(seen[0].headers.authorization, "Bearer at");
  assert.equal(seen[0].headers["chatgpt-account-id"], "acct");
  assert.equal(seen[0].headers["x-relay-mac"], undefined);
  assert.equal(seen[0].headers["x-relay-at"], undefined);
  assert.equal(seen[0].headers["x-relay-id"], undefined);
  assert.equal(timings.at(-1)?.transport, "http");
  assert.ok(timings.at(-1)!.first_response_ms >= 0);
  for (const name of Object.keys(stamped)) assert.equal(seen[0].headers[name], undefined, name);
});

test("refuses an unsigned, stale, or re-aimed request and never reaches the upstream", async () => {
  const unsigned = await send("GET", "/backend-api/codex/models", {});
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.headers.get("x-relay-error"), "authentication");
  assert.equal((await send("GET", "/backend-api/codex/models", signed("GET", "/backend-api/codex/models", Date.now() - 31_000))).status, 401);
  assert.equal((await send("GET", "/backend-api/codex/models", signed("GET", "/backend-api/other"))).status, 401);
  assert.equal((await send("POST", "/backend-api/codex/models", signed("GET", "/backend-api/codex/models"))).status, 401);
  assert.deepEqual(seen, []);
});

test("never follows a redirect, and answers its health check unsigned", async () => {
  assert.equal((await send("GET", "/redirect", signed("GET", "/redirect"))).status, 502);
  const health = await send("GET", "/healthz", {});
  assert.deepEqual([health.status, health.text], [200, "ok\n"]);
});

test("relays a signed WebSocket upgrade both ways, and refuses an unsigned one", async () => {
  const path = "/backend-api/codex/responses";
  const [response, socket] = await upgrade(path);
  assert.equal(response.statusCode, 101);
  assert.equal(await say(socket, "hello"), "echo:1:hello");
  assert.equal(seen[0].headers.authorization, "Bearer at");
  assert.equal(seen[0].headers["x-relay-mac"], undefined);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const timing = timings.at(-1)!;
  assert.equal(timing.transport, "websocket");
  assert.equal(timing.relay_id, "31cfcae9-1abd-4f50-a34b-3d94e809ce71");
  assert.ok(timing.connected_ms !== null && timing.first_response_ms >= timing.connected_ms);
  assert.equal(seen[0].headers["x-relay-id"], undefined);
  socket.destroy();
  const refused = request(base + path, { agent: false, headers: { connection: "Upgrade", upgrade: "websocket" } });
  refused.end();
  const [denied] = (await once(refused, "response")) as [IncomingMessage];
  assert.equal(denied.statusCode, 401);
  denied.resume();
});

test("ends the connection of a refused upgrade, so no later request passes through it unread", { timeout: 5_000 }, async () => {
  accept = refuse;
  const path = "/backend-api/codex/responses";
  const socket = connect(Number(new URL(base).port), "127.0.0.1");
  const heads = (extra: Record<string, string>) => Object.entries({ host: "relay", ...signed("GET", path), ...extra }).map(([name, value]) => `${name}: ${value}\r\n`).join("");
  let answer = "";
  socket.on("data", (chunk) => (answer += chunk));
  socket.write(`GET ${path} HTTP/1.1\r\n${heads({ connection: "Upgrade", upgrade: "websocket" })}\r\n`);
  while (!answer.endsWith("busy")) await once(socket, "data");
  const refusals = seen.length;
  socket.on("error", () => {});
  socket.write(`GET /next HTTP/1.1\r\n${heads({})}\r\n`);
  await once(socket, "close");
  assert.match(answer, /^HTTP\/1\.1 503 /);
  assert.match(answer, /connection: close/i);
  assert.equal(seen.length, refusals);
  assert.equal(seen.some((request) => request.url === "/next"), false);
});

test("asks for a socket again when the first is slow or refused, and uses whichever is accepted", { timeout: 5_000 }, async () => {
  for (const first of [() => {}, refuse]) {
    seen = [];
    accept = (socket, ask) => (ask === 1 ? first(socket) : agree(socket, ask));
    const started = Date.now();
    const [response, socket] = await upgrade("/backend-api/codex/responses");
    assert.equal(response.statusCode, 101);
    assert.ok(Date.now() - started < 1_500);
    assert.equal(await say(socket, "hello"), "echo:2:hello");
    assert.equal(seen.length, 2);
    socket.destroy();
  }
});

test("asks only once while the upstream is as quick as usual, and closes the one it did not use", { timeout: 5_000 }, async () => {
  accept = (socket, ask) => void setTimeout(() => agree(socket, ask), 200);
  const [, quick] = await upgrade("/quick");
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(seen.length, 1);
  assert.equal(timings.at(-1)!.asks, 1);
  quick.destroy();

  seen = [];
  const before = tunnels.length;
  accept = (socket, ask) => void setTimeout(() => agree(socket, ask), ask === 1 ? 900 : 1_000);
  const [, socket] = await upgrade("/slow");
  assert.equal(await say(socket, "hello"), "echo:1:hello");
  assert.equal(timings.at(-1)!.asks, 2);
  assert.ok(timings.at(-1)!.connected_ms! < 700);
  const other = tunnels[before + 1]!;
  if (!other.destroyed) await once(other, "close");
  socket.destroy();
});

test("closes the upstream's end once the gateway leaves", { timeout: 5_000 }, async () => {
  const [, socket] = await upgrade("/backend-api/codex/responses");
  const upstreamEnd = tunnels.at(-1)!;
  socket.destroy();
  await once(upstreamEnd, "close");
});

test("holds the socket a sleeping machine leaves, and gives it back for its ticket", { timeout: 5_000 }, async () => {
  extensions = "permessage-deflate; server_no_context_takeover; client_no_context_takeover";
  const [first, socket] = await upgrade(SOCKETS);
  const ticket = ticketOf(first);
  assert.match(ticket, /^m1\.[\w-]{32}$/);
  assert.equal(await say(socket, "one"), "echo:1:one");
  assert.deepEqual(await leave(socket), control(CLOSE, closing(LEAVE), "server"));

  const upstreamEnd = tunnels.at(-1)!;
  const heard = once(upstreamEnd, "data");
  upstreamEnd.write(control(PING, Buffer.from("there?"), "server"));
  assert.ok((await heard)[0].equals(control(0x0a, Buffer.from("there?"), "client")));
  upstreamEnd.write(message("late", "server"));

  const [again, next] = await upgrade(SOCKETS, { [TICKET]: ticket, "sec-websocket-extensions": "permessage-deflate" });
  assert.equal(again.headers["sec-websocket-accept"], "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  assert.equal(again.headers["sec-websocket-extensions"], extensions);
  assert.equal(ticketOf(again), ticket);
  assert.equal(String((await once(next, "data"))[0].subarray(2)), "late");
  assert.equal(await say(next, "two"), "echo:1:two");
  assert.equal(seen.length, 1);
  assert.equal(timings.at(-1)!.asks, 0);
  assert.deepEqual(left.map(({ end }) => end), ["taken up"]);
  next.destroy();
  await once(upstreamEnd, "close");
});

test("gives a held socket to nobody else, and only once", { timeout: 5_000 }, async () => {
  const [first, socket] = await upgrade(SOCKETS);
  const ticket = ticketOf(first);
  await leave(socket);
  for (const [path, headers] of [[SOCKETS, { [TICKET]: "m1.guess" }], [SOCKETS, { [TICKET]: ticket, "chatgpt-account-id": "other" }], ["/backend-api/codex/other", { [TICKET]: ticket }]] as const) {
    const [response, other] = await upgrade(path, headers);
    assert.notEqual(ticketOf(response), ticket);
    other.destroy();
  }
  const [own, held] = await upgrade(SOCKETS, { [TICKET]: ticket });
  const [second, other] = await upgrade(SOCKETS, { [TICKET]: ticket });
  assert.equal(ticketOf(own), ticket);
  assert.notEqual(ticketOf(second), ticket);
  assert.equal(await say(held, "mine"), "echo:1:mine");
  held.destroy();
  other.destroy();
});

test("opens a new socket when the upstream has left the held one, or no longer answers on it", { timeout: 8_000 }, async () => {
  for (const [gone, end] of [[(socket: Duplex) => socket.destroy(), "closed"], [(socket: Duplex) => socket.removeAllListeners("data"), "taken up"]] as const) {
    seen = [];
    left = [];
    const [first, socket] = await upgrade(SOCKETS);
    await leave(socket);
    const held = tunnels.at(-1)!;
    gone(held);
    if (end === "closed") await until(() => left.length === 1);
    const [second, next] = await upgrade(SOCKETS, { [TICKET]: ticketOf(first) });
    assert.notEqual(ticketOf(second), ticketOf(first));
    assert.equal(await say(next, "two"), "echo:2:two");
    assert.deepEqual(left.map((one) => one.end), [end]);
    await until(() => held.destroyed);
    next.destroy();
  }
});

test("holds no socket that ends as usual, in the middle of a message, or whose messages lean on each other", { timeout: 5_000 }, async () => {
  for (const cut of [(socket: Duplex) => void socket.write(control(CLOSE, closing(1000), "client")), (socket: Duplex) => void socket.write(Buffer.concat([message("half", "client").subarray(0, 7), control(CLOSE, closing(LEAVE), "client")]))]) {
    const [first, socket] = await upgrade(SOCKETS);
    cut(socket);
    const upstreamEnd = tunnels.at(-1)!;
    socket.end();
    await once(upstreamEnd, "close");
    const [second, other] = await upgrade(SOCKETS, { [TICKET]: ticketOf(first) });
    assert.notEqual(ticketOf(second), ticketOf(first));
    other.destroy();
  }
  assert.deepEqual(left, []);
  extensions = "permessage-deflate";
  const [response, socket] = await upgrade(SOCKETS);
  assert.equal(response.headers[TICKET], undefined);
  assert.equal(await say(socket, "hello"), `echo:${seen.length}:hello`);
  socket.destroy();
});

test("lets go of the one an account left longest ago once it has left too many", { timeout: 5_000 }, async () => {
  const tickets: string[] = [];
  for (let i = 0; i < 21; i++) {
    const [response, socket] = await upgrade(SOCKETS);
    tickets.push(ticketOf(response));
    await leave(socket);
  }
  await until(() => left.length === 1);
  assert.equal(left[0]!.end, "too many");
  const [oldest, one] = await upgrade(SOCKETS, { [TICKET]: tickets[0]! });
  const [next, other] = await upgrade(SOCKETS, { [TICKET]: tickets[1]! });
  assert.notEqual(ticketOf(oldest), tickets[0]);
  assert.equal(ticketOf(next), tickets[1]);
  one.destroy();
  other.destroy();
});

test("lets go of a held socket before the upstream would end it", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const [, socket] = await upgrade(SOCKETS);
  const upstreamEnd = tunnels.at(-1)!;
  socket.write(control(CLOSE, closing(LEAVE), "client"));
  await once(socket.resume(), "end");
  t.mock.timers.tick(54 * 60_000);
  assert.deepEqual(left, []);
  t.mock.timers.tick(60_000);
  assert.deepEqual(left.map(({ end }) => end), ["too old"]);
  await once(upstreamEnd, "close");
});
