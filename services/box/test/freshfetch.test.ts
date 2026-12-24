import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { buffer } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { freshFetch } from "../src/freshfetch.ts";

async function serving(t: TestContext, answer: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(answer);
  let connections = 0;
  server.on("connection", () => connections++);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, connections: () => connections };
}

test("a request the machine froze in fails as it wakes, and the next one gets through", async (t) => {
  let silent = true;
  const gateway = await serving(t, (_req, res) => {
    if (!silent) res.end("here");
  });
  const now = Date.now;
  let slept = 0;
  t.mock.method(Date, "now", () => now() + slept);
  const asked = now();
  const lost = freshFetch(gateway.url, { signal: AbortSignal.timeout(30_000) });
  setTimeout(() => { slept = 60_000; }, 100);
  await assert.rejects(lost, (error: Error) => error instanceof TypeError && /slept/.test(error.message));
  assert(now() - asked < 2_000);
  silent = false;
  assert.equal(await (await freshFetch(gateway.url)).text(), "here");
});

test("an answer cut off by a sleep fails too, instead of ending early", async (t) => {
  const gateway = await serving(t, (_req, res) => {
    res.write("half");
  });
  const now = Date.now;
  let slept = 0;
  t.mock.method(Date, "now", () => now() + slept);
  const answer = await freshFetch(gateway.url, { signal: AbortSignal.timeout(30_000) });
  slept = 60_000;
  await assert.rejects(answer.text(), /slept/);
});

test("no two requests share a connection", async (t) => {
  const gateway = await serving(t, (_req, res) => res.end("ok"));
  for (let i = 0; i < 3; i++) await (await freshFetch(gateway.url)).text();
  assert.equal(gateway.connections(), 3);
});

test("sends and answers what fetch does", async (t) => {
  const gateway = await serving(t, async (req, res) => {
    const body = await buffer(req);
    if (req.url === "/none") return res.writeHead(204).end();
    if (req.url === "/moved") return res.writeHead(302, { location: "/" }).end();
    res.writeHead(201, { "content-type": "application/json", "x-asked": [req.method!, req.headers.authorization!] }).end(JSON.stringify({ length: req.headers["content-length"], body: body.toString("base64") }));
  });
  const bytes = Uint8Array.from([0, 1, 254, 255]);
  const answer = await freshFetch(new URL(gateway.url), { method: "PUT", headers: { authorization: "Bearer x" }, body: bytes });
  assert.equal(answer.status, 201);
  assert.equal(answer.headers.get("x-asked"), "PUT, Bearer x");
  assert.deepEqual(await answer.json(), { length: "4", body: Buffer.from(bytes).toString("base64") });
  assert.equal((await freshFetch(gateway.url + "none")).status, 204);
  assert.equal((await freshFetch(gateway.url + "moved")).status, 302);
});

test("fails the way fetch does, for callers that tell a late answer from none", async (t) => {
  const gateway = await serving(t, (req, res) => {
    if (req.url === "/half") res.write("half");
  });
  await assert.rejects(freshFetch(gateway.url, { signal: AbortSignal.timeout(50) }), { name: "TimeoutError" });
  const half = await freshFetch(gateway.url + "half", { signal: AbortSignal.timeout(200) });
  await assert.rejects(half.text(), { name: "TimeoutError" });
  await assert.rejects(freshFetch(gateway.url, { signal: AbortSignal.abort() }), { name: "AbortError" });
  await assert.rejects(freshFetch("http://127.0.0.1:1/"), TypeError);
});
