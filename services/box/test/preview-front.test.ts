import assert from "node:assert/strict";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo } from "node:net";
import { after, describe, test } from "node:test";
import { Front } from "../src/preview/front.ts";

const REVISION = "4f0c".padEnd(40, "0");

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createTcpServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

/** An app that echoes what reached it, redirects /old, 404s /missing, and upgrades /hmr to an echo socket. */
function app(port: number): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.url === "/old") return void res.writeHead(302, { location: "/new" }).end();
    if (req.url === "/missing") return void res.writeHead(404).end("no");
    res.writeHead(200, { "content-type": "application/json", "x-preview-revision": "forged" }).end(JSON.stringify(req.headers));
  });
  server.on("upgrade", (req, socket) => {
    server.on("close", () => socket.destroy());
    socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n");
    socket.on("data", (chunk) => socket.write(chunk));
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

function get(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    })
      .on("error", reject)
      .end();
  });
}

describe("the front proxy", async () => {
  const appPort = await freePort();
  const appServer = await app(appPort);
  const front = new Front({ port: 0, appPort, revision: REVISION });
  const port = await front.listen("127.0.0.1");
  after(() => {
    front.close();
    appServer.close();
    appServer.closeAllConnections();
  });

  test("every answer carries the head's revision and noindex, whatever the app said", async () => {
    for (const [path, status] of [["/", 200], ["/missing", 404], ["/old", 302]] as const) {
      const r = await get(port, path);
      assert.equal(r.status, status, path);
      assert.equal(r.headers["x-preview-revision"], REVISION, path);
      assert.equal(r.headers["x-robots-tag"], "noindex", path);
    }
    assert.equal((await get(port, "/old")).headers.location, "/new");
  });

  test("robots.txt disallows everything without asking the app", async () => {
    const r = await get(port, "/robots.txt");
    assert.deepEqual([r.status, r.body, r.headers["x-preview-revision"]], [200, "User-agent: *\nDisallow: /\n", REVISION]);
  });

  test("the app sees https, the caller's Host, and never the caller's Authorization", async () => {
    const seen = JSON.parse((await get(port, "/", { host: "site-pr-1--p--default--o.sprites.app", authorization: "Bearer evil", "x-forwarded-proto": "http" })).body);
    assert.equal(seen.host, "site-pr-1--p--default--o.sprites.app");
    assert.equal(seen["x-forwarded-proto"], "https");
    assert.equal(seen.authorization, undefined);
  });

  test("a WebSocket upgrade passes both ways with the two headers on the 101", async () => {
    const socket = connect(port, "127.0.0.1");
    const received: Buffer[] = [];
    socket.on("data", (c: Buffer) => received.push(c));
    await new Promise((resolve) => socket.on("connect", resolve));
    socket.write("GET /hmr HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    await new Promise((resolve) => setTimeout(resolve, 100));
    socket.write("ping");
    await new Promise((resolve) => setTimeout(resolve, 100));
    socket.destroy();
    const text = Buffer.concat(received).toString();
    assert.match(text, /^HTTP\/1\.1 101 Switching Protocols\r\n/);
    assert.match(text, new RegExp(`x-preview-revision: ${REVISION}\r\n`));
    assert.match(text, /x-robots-tag: noindex\r\n/);
    assert.ok(text.endsWith("\r\n\r\nping"), JSON.stringify(text));
  });

  test("an app that stopped listening is a 503 asking to retry in 2 s", async () => {
    const deadPort = await freePort();
    const dead = new Front({ port: 0, appPort: deadPort, revision: REVISION });
    const listening = dead.listen("127.0.0.1");
    const late = await app(deadPort);
    const frontPort = await listening;
    late.close();
    late.closeAllConnections();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const r = await get(frontPort, "/");
    dead.close();
    assert.deepEqual([r.status, r.headers["retry-after"], r.headers["x-preview-revision"]], [503, "2", REVISION]);
  });

  test("it listens only once the app accepts", async () => {
    const laterPort = await freePort();
    const waiting = new Front({ port: 0, appPort: laterPort, revision: REVISION });
    let listened = false;
    const listening = waiting.listen("127.0.0.1").then((p) => ((listened = true), p));
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(listened, false);
    const late = await app(laterPort);
    await listening;
    waiting.close();
    late.close();
    late.closeAllConnections();
  });
});
