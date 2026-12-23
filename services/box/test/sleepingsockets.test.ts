// A harness, the box, the relay, and a model, each with its own end of the socket, and a sleep between two turns.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import type { LineTiming } from "../../egress/src/lines.ts";
import { type RelayTiming, mac, relay } from "../../egress/src/relay.ts";
import { GatewayAuth } from "../src/machineauth.ts";

const SECRET = "s".repeat(40);
const servers: Server[] = [];
let models: WebSocketServer;
let auth: GatewayAuth;
/** Every handshake that reached the model. */
let asked: string[];
let left: LineTiming["end"][];
let gatewaySockets: Set<Duplex>;
/** Whether the gateway passes anything on. */
let reach: boolean;

async function listen(server: Server): Promise<number> {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

beforeEach(async () => {
  asked = [];
  const ends: LineTiming["end"][] = (left = []);
  gatewaySockets = new Set();
  reach = true;
  models = new WebSocketServer({ noServer: true, perMessageDeflate: { threshold: 0 } });
  const model = createServer();
  model.on("upgrade", (req: IncomingMessage, socket, head) => {
    asked.push(String(req.headers["x-codex-turn-metadata"]));
    assert.equal(req.headers["x-bucky-line"], undefined);
    models.handleUpgrade(req, socket, head, (ws) => {
      let turns = 0;
      ws.on("message", (data) => ws.send(`turn ${++turns}: ${data}`));
    });
  });
  const upstream = `http://127.0.0.1:${await listen(model)}`;
  const egress = await listen(relay({ secret: SECRET, upstream, timing: (value: RelayTiming | LineTiming) => void (value.event === "egress.left" && ends.push(value.end)) }));

  const gateway = createServer((_req, res) =>
    res.end(JSON.stringify({ claude: null, codex: { env: {}, config: {}, chatgpt: { accountId: "acct", accessToken: "a" } }, git: {}, leases: { openai: "openai-1", expiresAt: Date.now() + 300_000 } })));
  gateway.on("upgrade", (req: IncomingMessage, socket: Duplex, head) => {
    gatewaySockets.add(socket);
    if (!reach) return;
    const path = req.url!.replace("/model/chatgpt", "");
    const at = String(Date.now());
    const headers = { ...req.headers, "chatgpt-account-id": "acct", "x-relay-at": at, "x-relay-mac": mac(SECRET, at, "GET", path) };
    request({ port: egress, path, headers, agent: false }).on("upgrade", (answer, onward, early) => {
      socket.write(["HTTP/1.1 101 Switching Protocols", ...Object.entries(answer.headers).map(([name, value]) => `${name}: ${value}`)].join("\r\n") + "\r\n\r\n");
      if (early.length) socket.write(early);
      if (head.length) onward.write(head);
      socket.on("error", () => onward.destroy()).pipe(onward).on("error", () => socket.destroy()).pipe(socket);
    }).on("error", () => socket.destroy()).end();
  });
  auth = await GatewayAuth.start(new URL(`http://127.0.0.1:${await listen(gateway)}`), "bk1.test");
  await auth.ready();
});

afterEach(() => {
  auth.close();
  for (const ws of models.clients) ws.terminate();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  for (const socket of gatewaySockets) socket.destroy();
});

async function dial(turn: string, conversation = "s1"): Promise<WebSocket> {
  const { codex } = auth.current()!;
  const url = JSON.parse(codex!.config.openai_base_url).replace("https:", "wss:") + "/responses";
  const ws = new WebSocket(url, { ca: readFileSync(codex!.env.CODEX_CA_CERTIFICATE), perMessageDeflate: { threshold: 0 }, headers: { "session-id": conversation, "x-codex-turn-metadata": turn } });
  ws.on("error", () => {});
  await once(ws, "open");
  return ws;
}

const LONG = "what the model has of the conversation ".repeat(2_000);

async function say(ws: WebSocket, text: string): Promise<string> {
  const heard = once(ws, "message", { signal: AbortSignal.timeout(3_000) });
  ws.send(text);
  return String((await heard)[0]);
}

async function until(what: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Every connection the machine had is gone after it. */
async function sleep(ms = 60_000): Promise<void> {
  await auth.leave();
  for (const socket of gatewaySockets) socket.destroy();
  gatewaySockets.clear();
  auth.awoke(ms);
}

describe("the model sockets of a machine that sleeps, held by the relay", () => {
  test("carry the next turn as though nothing had happened, sleep after sleep", async () => {
    const ws = await dial("t1");
    assert.equal(await say(ws, LONG), `turn 1: ${LONG}`);
    for (let turn = 2; turn <= 4; turn++) {
      await sleep();
      assert.equal(models.clients.size, 1);
      auth.reopen(["s1"]);
      assert.equal(await say(ws, LONG), `turn ${turn}: ${LONG}`);
    }
    assert.deepEqual(asked, ["t1"]);
    assert.deepEqual(left, ["taken up", "taken up", "taken up"]);
  });

  test("are taken up when the harness speaks, though nobody expected it to", async () => {
    const ws = await dial("t1");
    await say(ws, "one");
    await auth.leave();
    assert.equal(await say(ws, "two"), "turn 2: two");
    assert.deepEqual(asked, ["t1"]);
  });

  test("keep what the model says to a machine that sleeps, and answer its pings", async () => {
    const ws = await dial("t1");
    await say(ws, "one");
    await sleep();
    const [model] = models.clients;
    model!.ping("still there?");
    assert.equal(String((await once(model!, "pong", { signal: AbortSignal.timeout(1_000) }))[0]), "still there?");
    model!.send("by the way");
    const heard = once(ws, "message", { signal: AbortSignal.timeout(3_000) });
    auth.reopen(["s1"]);
    assert.equal(String((await heard)[0]), "by the way");
    assert.equal(await say(ws, "two"), "turn 2: two");
  });

  test("end when the model has gone meanwhile, with the next one open for the harness by then", async () => {
    const ws = await dial("t1");
    await say(ws, "one");
    await sleep();
    for (const model of models.clients) model.terminate();
    await until("the end of the held one", () => left.length === 1);
    const closed = once(ws, "close", { signal: AbortSignal.timeout(3_000) });
    auth.reopen(["s1"]);
    await closed;
    assert.equal(await say(await dial("t2"), "two"), "turn 1: two");
    assert.deepEqual(asked, ["t1", "t1"]);
    assert.deepEqual(left, ["closed"]);
  });

  test("are not taken up once they are too old for the relay to have held them", async (t) => {
    const ws = await dial("t1");
    await say(ws, "one");
    await auth.leave();
    const clock = Date.now;
    t.mock.method(Date, "now", () => clock() + 51 * 60_000);
    const closed = once(ws, "close", { signal: AbortSignal.timeout(1_000) });
    auth.awoke(51 * 60_000);
    await closed;
  });

  test("leave the harness to dial for itself when the relay does not answer, or the machine sleeps before it did", { timeout: 15_000 }, async () => {
    for (const again of [() => {}, () => auth.awoke(60_000)]) {
      const ws = await dial("t1");
      await say(ws, "one");
      await sleep();
      reach = false;
      auth.reopen(["s1"]);
      const closed = once(ws, "close", { signal: AbortSignal.timeout(6_000) });
      ws.send("two");
      again();
      await closed;
      reach = true;
      assert.equal(await say(await dial("t2"), "two"), "turn 1: two");
    }
  });

  test("belong each to its own conversation", async () => {
    const lines = await Promise.all(["a", "b", "c"].map((id) => dial(id, id)));
    await Promise.all(lines.map((ws) => say(ws, "one")));
    await sleep();
    auth.reopen(["a", "c"]);
    await until("the two", () => left.length === 2);
    assert.deepEqual(await Promise.all(lines.map((ws, i) => say(ws, String(i)))), ["turn 2: 0", "turn 2: 1", "turn 2: 2"]);
    assert.equal(asked.length, 3);
  });

  test("end with the harness's own", async () => {
    const ws = await dial("t1");
    await say(ws, "one");
    await sleep();
    auth.reopen(["s1"]);
    assert.equal(await say(ws, "two"), "turn 2: two");
    ws.close();
    await until("no socket at the model", () => models.clients.size === 0);
  });
});
