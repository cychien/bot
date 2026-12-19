import assert from "node:assert/strict";
import { once } from "node:events";
import { type IncomingMessage, type Server, createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { type RelayTiming, mac, relay } from "../src/relay.ts";

const SECRET = "s".repeat(40);
const timings: RelayTiming[] = [];
let upstream: Server;
let server: Server;
let base: string;
const tunnels: import("node:stream").Duplex[] = [];
let seen: { method: string; url: string; headers: IncomingMessage["headers"]; body: string }[] = [];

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
    tunnels.push(socket);
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: "" });
    socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n");
    socket.on("data", (chunk) => socket.write(`echo:${chunk}`));
  });
  const up = await listen(upstream);
  server = relay({ timing: (sample) => timings.push(sample), secret: SECRET, upstream: `http://127.0.0.1:${up}` });
  base = `http://127.0.0.1:${await listen(server)}`;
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

async function send(method: string, path: string, headers: Record<string, string>, body?: string) {
  const response = await fetch(base + path, { method, headers, body, redirect: "manual" });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

test("forwards a signed request to its one upstream, streamed, without the relay's own headers or Cloudflare's", async () => {
  seen = [];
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
  seen = [];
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
  seen = [];
  const path = "/backend-api/codex/responses";
  const upgraded = request(base + path, { agent: false, headers: { ...signed("GET", path), connection: "Upgrade", upgrade: "websocket", authorization: "Bearer at" } });
  upgraded.end();
  const [response, socket] = (await once(upgraded, "upgrade")) as [IncomingMessage, import("node:net").Socket];
  assert.equal(response.statusCode, 101);
  socket.write("hello");
  const [echo] = (await once(socket, "data")) as [Buffer];
  assert.equal(echo.toString(), "echo:hello");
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
