import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { GatewayAuth } from "../src/machineauth.ts";
import { ANSWER_MS } from "../src/modelsockets.ts";

let gateway: Server;
let models: WebSocketServer;
let auth: GatewayAuth;
/** Every model socket the gateway was asked for, by the turn its handshake names. */
let asked: string[];
let answer: (accept: () => void, socket: Duplex) => void;
let greeting: string | null;

beforeEach(async () => {
  asked = [];
  answer = (accept) => accept();
  greeting = null;
  gateway = createServer((_req, res) =>
    res.end(JSON.stringify({ claude: null, codex: { env: {}, config: {}, chatgpt: { accountId: "acct", accessToken: "a" } }, git: {}, leases: { openai: "openai-1", expiresAt: Date.now() + 300_000 } })));
  models = new WebSocketServer({ noServer: true });
  gateway.on("upgrade", (req: IncomingMessage, socket, head) => {
    asked.push(String(req.headers["x-codex-turn-metadata"]));
    answer(() => models.handleUpgrade(req, socket, head, (ws) => {
      if (greeting) ws.send(greeting);
      ws.on("message", (data) => ws.send(`model: ${data}`));
    }), socket);
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  auth = await GatewayAuth.start(new URL("http://127.0.0.1:" + (gateway.address() as AddressInfo).port), "bk1.test");
  await auth.ready();
});

afterEach(() => {
  auth.close();
  for (const ws of models.clients) ws.terminate();
  gateway.closeAllConnections();
  gateway.close();
});

async function dial(turn: string, headers: Record<string, string> = {}): Promise<WebSocket> {
  const { codex } = auth.current()!;
  const url = JSON.parse(codex!.config.openai_base_url).replace("https:", "wss:") + "/responses";
  const ws = new WebSocket(url, { ca: readFileSync(codex!.env.CODEX_CA_CERTIFICATE), headers: { "session-id": "s1", "x-codex-turn-metadata": turn, ...headers } });
  ws.on("error", () => {});
  await once(ws, "open");
  return ws;
}

async function say(ws: WebSocket, text: string): Promise<string> {
  const heard = once(ws, "message", { signal: AbortSignal.timeout(2000) });
  ws.send(text);
  return String((await heard)[0]);
}

async function until(what: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function lose(): Promise<void> {
  for (const upstream of models.clients) upstream.terminate();
  await until("no socket upstream", () => models.clients.size === 0);
  await new Promise((r) => setTimeout(r, 10));
}

async function sleepAfter(turn: string): Promise<void> {
  const ws = await dial(turn);
  assert.equal(await say(ws, "one"), "model: one");
  const closed = once(ws, "close");
  await lose();
  await closed;
}

/** What a sleep does to a connection its peer has forgotten: it still looks open, and nothing comes back on it. */
function silence(): void {
  for (const ws of models.clients) (ws as unknown as { _socket: Socket })._socket.pause();
}

describe("the model sockets of a machine that slept", () => {
  test("carry on after a nap when they still answer, and need no other", async () => {
    const ws = await dial("t1");
    assert.equal(await say(ws, "one"), "model: one");
    auth.awoke(8_000);
    auth.reopen(["s1"]);
    assert.equal(await say(ws, "two"), "model: two");
    await new Promise((r) => setTimeout(r, ANSWER_MS + 200));
    assert.equal(await say(ws, "three"), "model: three");
    assert.equal(models.clients.size, 1);
  });

  test("end at once after a longer sleep, though they might answer yet", async () => {
    const ws = await dial("t1");
    assert.equal(await say(ws, "one"), "model: one");
    const closed = once(ws, "close", { signal: AbortSignal.timeout(ANSWER_MS / 2) });
    auth.awoke(20_000);
    auth.reopen(["s1"]);
    await closed;
    await until("the next one", () => asked.length === 2);
  });

  test("end soon after a nap when nothing answers on them, with the next one open by then", async () => {
    const ws = await dial("t1");
    assert.equal(await say(ws, "one"), "model: one");
    silence();
    const closed = once(ws, "close", { signal: AbortSignal.timeout(ANSWER_MS + 500) });
    auth.awoke(8_000);
    auth.reopen(["s1"]);
    ws.send("into the void");
    await closed;
    answer = (_accept, socket) => socket.destroy();
    assert.equal(await say(await dial("t2"), "two"), "model: two");
    assert.deepEqual(asked, ["t1", "t1"]);
  });

  test("are open again before the harness asks, which finds its own waiting", async () => {
    await sleepAfter("t1");
    auth.reopen(["s1"]);
    await until("the spare", () => models.clients.size === 1);
    answer = (_accept, socket) => socket.destroy();
    const ws = await dial("t2");
    assert.equal(await say(ws, "two"), "model: two");
    assert.deepEqual(asked, ["t1", "t1"]);
    ws.terminate();
    await until("the end of both halves", () => models.clients.size === 0);
  });

  test("are waited for while they open, not opened twice", async () => {
    await sleepAfter("t1");
    answer = (accept) => setTimeout(accept, 300);
    auth.reopen(["s1"]);
    auth.reopen(["s1"]);
    await until("the spare's handshake", () => asked.length === 2);
    assert.equal(await say(await dial("t2"), "two"), "model: two");
    assert.equal(asked.length, 2);
  });

  test("go only to the conversation, account and protocol they were opened for", async () => {
    await sleepAfter("t1");
    auth.reopen(["s1"]);
    await until("the spare", () => models.clients.size === 1);
    const others: Record<string, Record<string, string>> = {
      other: { "session-id": "s2" }, account: { "chatgpt-account-id": "b" }, beta: { "openai-beta": "v3" }, retry: { "x-codex-turn-state": "sticky" },
    };
    for (const turn in others) assert.equal(await say(await dial(turn, others[turn]), turn), `model: ${turn}`);
    assert.deepEqual(asked, ["t1", "t1", "other", "account", "beta", "retry"]);
  });

  test("hand over what the model said first", async () => {
    await sleepAfter("t1");
    greeting = "ready";
    auth.reopen(["s1"]);
    await until("the spare", () => models.clients.size === 1);
    await new Promise((r) => setTimeout(r, 50));
    const { codex } = auth.current()!;
    const ws = new WebSocket(JSON.parse(codex!.config.openai_base_url).replace("https:", "wss:") + "/responses", { ca: readFileSync(codex!.env.CODEX_CA_CERTIFICATE), headers: { "session-id": "s1" } });
    assert.equal(String((await once(ws, "message"))[0]), "ready");
    assert.equal(asked.length, 2);
  });

  test("leave the harness to dial for itself when one was refused, lost or never answered", async () => {
    for (const failure of [
      (_accept: () => void, socket: Duplex) => void socket.end("HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\n\r\n"),
      (accept: () => void) => (accept(), void setTimeout(() => models.clients.forEach((ws) => ws.terminate()), 20)),
      () => {},
    ]) {
      asked = [];
      answer = (accept) => accept();
      await sleepAfter("t1");
      answer = failure;
      auth.reopen(["s1"]);
      await until("the spare's handshake", () => asked.length === 2);
      await new Promise((r) => setTimeout(r, 60));
      answer = (accept) => accept();
      const started = Date.now();
      const ws = await dial("t2");
      assert.equal(await say(ws, "two"), "model: two");
      assert.deepEqual(asked, ["t1", "t1", "t2"]);
      assert.ok(Date.now() - started < 3500);
      ws.terminate();
      await until("no socket upstream", () => models.clients.size === 0);
    }
  });

  test("end with the next sleep when nobody took them, and open again at the hint after it", async () => {
    await sleepAfter("t1");
    for (let wake = 2; wake <= 3; wake++) {
      auth.reopen(["s1"]);
      await until("the spare", () => models.clients.size === 1);
      auth.awoke(8_000);
      await until("no socket upstream", () => models.clients.size === 0);
      assert.equal(asked.length, wake);
    }
  });

  test("are opened anew once the clock says the provider has given up on them, however little of it the machine was awake for", async (t) => {
    await sleepAfter("t1");
    auth.reopen(["s1"]);
    await until("the spare", () => models.clients.size === 1);
    const clock = Date.now;
    t.mock.method(Date, "now", () => clock() + 31_000);
    auth.reopen(["s1"]);
    await until("the next spare", () => asked.length === 3);
    await until("the end of the first", () => models.clients.size === 1);
    assert.equal(await say(await dial("t2"), "two"), "model: two");
    assert.equal(asked.length, 3);
  });

  test("open for the conversations named, however their harness signs in by now, and never for one still open", async () => {
    const lines = new Map<string, WebSocket>();
    for (const id of ["a", "b", "c", "d"]) lines.set(id, await dial(id, { "session-id": id, authorization: "Bearer placeholder-1" }));
    auth.reopen(["a", "d"]);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(asked, ["a", "b", "c", "d"]);
    await lose();
    asked = [];
    auth.reopen(["a", "d", "of another harness"]);
    await until("the spares", () => models.clients.size === 2);
    assert.deepEqual(asked.toSorted(), ["a", "d"]);
    assert.equal(await say(await dial("a2", { "session-id": "a", authorization: "Bearer placeholder-2" }), "two"), "model: two");
    assert.equal(asked.length, 2);
  });

  test("open as the conversation itself last asked, not as a subagent of it did", async () => {
    const asks: Record<string, Record<string, string>> = {
      before: { "thread-id": "s1", "x-client-request-id": "s1", "openai-beta": "v2" },
      own: { "thread-id": "s1", "x-client-request-id": "s1", "openai-beta": "v3" },
      subagent: { "thread-id": "s2", "x-client-request-id": "s2", "x-codex-parent-thread-id": "s1" },
    };
    for (const turn in asks) await dial(turn, asks[turn]);
    await lose();
    asked = [];
    auth.reopen(["s1"]);
    await until("the spare", () => models.clients.size === 1);
    assert.deepEqual(asked, ["own"]);
  });
});
