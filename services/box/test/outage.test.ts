// A network that goes away under a harness's request for its model: real sockets, a gateway that fails on demand.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { request } from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import type { Stall } from "../../chat/src/wire.ts";
import { GatewayAuth } from "../src/machineauth.ts";
import { PATIENCE_MS, Unreached, through } from "../src/outage.ts";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** What Cloudflare serves for an origin it cannot reach. */
const PAGE: Handler = (_req, res) => void res.writeHead(502, { "content-type": "text/html", "retry-after": "60" }).end("<title>502: Bad gateway</title>");
const CUT: Handler = (req) => void req.socket.destroy();
const says = (status: number, headers: Record<string, string> = {}): Handler => (_req, res) => void res.writeHead(status, headers).end("model says");

let gateway: Server;
let sockets: WebSocketServer;
let auth: GatewayAuth;
/** How each request for the model goes, in order; the last one stands for all after it. */
let script: Handler[];
let asked: { url: string; auth: string | undefined; body: string }[];
let signIn: Handler;
let leaseMs: number;
let heard: (string | { stall: Stall })[];
let mayWait: boolean;

beforeEach(async () => {
  script = [says(200)];
  asked = [];
  heard = [];
  mayWait = true;
  leaseMs = 300_000;
  signIn = (_req, res) => void res.end(JSON.stringify({
    claude: { env: {} }, codex: { env: {}, config: {}, chatgpt: { accountId: "acct", accessToken: "a" } }, git: {},
    leases: { anthropic: "anthropic-1", openai: "openai-1", expiresAt: Date.now() + leaseMs },
  }));
  gateway = createServer(async (req, res) => {
    if (req.url === "/v1/machine/auth") return signIn(req, res);
    let body = "";
    for await (const chunk of req) body += chunk;
    asked.push({ url: req.url!, auth: req.headers.authorization, body });
    (script.length > 1 ? script.shift()! : script[0]!)(req, res);
  });
  sockets = new WebSocketServer({ noServer: true });
  gateway.on("upgrade", (req, socket, head) => {
    asked.push({ url: req.url!, auth: req.headers.authorization, body: "" });
    const step = script.length > 1 ? script.shift()! : script[0]!;
    if (step === CUT) return socket.destroy();
    if (step === PAGE) return socket.end("HTTP/1.1 502 Bad Gateway\r\nRetry-After: 60\r\nContent-Length: 0\r\n\r\n");
    sockets.handleUpgrade(req, socket, head, () => {});
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  await connect();
});

async function connect(): Promise<void> {
  auth = await GatewayAuth.start(new URL("http://127.0.0.1:" + (gateway.address() as AddressInfo).port), "bk1.test");
  auth.watch = {
    unanswered: (session, stall) => (heard.push(session, { stall }), mayWait),
    answered: (session) => void heard.push(session),
  };
  await auth.ready();
}

afterEach(() => {
  auth.close();
  for (const ws of sockets.clients) ws.terminate();
  gateway.closeAllConnections();
  gateway.close();
});

function ask(session: string | undefined, path = "/v1/messages?beta=true", signal?: AbortSignal): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  const { claude } = auth.current(session)!;
  return new Promise((resolve, reject) => {
    request(claude!.env.ANTHROPIC_BASE_URL + path, { ca: readFileSync(claude!.env.NODE_EXTRA_CA_CERTS!), method: "POST", signal }, async (res) => {
      let body = "";
      for await (const chunk of res) body += chunk;
      resolve({ status: res.statusCode!, headers: res.headers, body });
    }).on("error", reject).end('{"messages":[]}');
  });
}

describe("a session's request for its model", () => {
  test("waits out a lost network and an error page on the way, and brings only the model's answer", async () => {
    script = [CUT, PAGE, says(200)];
    const started = Date.now();
    const { status, headers, body } = await ask("s1");
    assert.deepEqual([status, body], [200, "model says"]);
    assert.equal(headers["retry-after"], undefined);
    assert.ok(Date.now() - started < 3_000);
    const same = { url: "/model/anthropic/v1/messages?beta=true", auth: "Bearer anthropic-1", body: '{"messages":[]}' };
    assert.deepEqual(asked, [same, same, same]);
    assert.deepEqual(heard, ["s1", { stall: "unreachable" }, "s1", { stall: "unreachable" }, "s1"]);
  });

  test("brings a busy model's own answer at once, with when to come back", async () => {
    for (const status of [429, 500, 503, 529]) {
      heard = [];
      script = [says(status, { "retry-after": "7" })];
      const answer = await ask("s1");
      assert.deepEqual([answer.status, answer.headers["retry-after"], answer.body], [status, "7", "model says"]);
      assert.deepEqual(heard, ["s1", { stall: "busy" }]);
    }
    heard = [];
    script = [says(400)];
    assert.equal((await ask("s1")).status, 400);
    assert.deepEqual(heard, ["s1"]);
    assert.equal(asked.length, 5);
  });

  test("fails at once, with no minute to sit out, when it may not wait", async () => {
    mayWait = false;
    script = [PAGE];
    const { status, headers } = await ask("s1");
    assert.deepEqual([status, headers["retry-after"], asked.length], [503, undefined, 1]);
  });

  test("is not asked again once its harness hung up", async () => {
    script = [PAGE];
    const hungUp = new AbortController();
    const answer = ask("s1", undefined, hungUp.signal);
    while (asked.length === 0) await new Promise((r) => setTimeout(r, 5));
    hungUp.abort();
    await assert.rejects(answer);
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(asked.length, 1);
  });

  test("waits for a new sign-in the gateway cannot give now, and fails at once when it refuses one", async () => {
    const granted = signIn;
    const reconnectExpired = async () => {
      auth.close();
      [leaseMs, signIn] = [-1, granted];
      await connect();
      leaseMs = 300_000;
    };
    await reconnectExpired();
    let tries = 0;
    signIn = (req, res) => (++tries < 3 ? CUT : granted)(req, res);
    assert.equal((await ask("s1")).status, 200);
    assert.equal(tries, 3);
    assert.deepEqual(heard, ["s1", { stall: "unreachable" }, "s1", { stall: "unreachable" }, "s1"]);

    await reconnectExpired();
    heard = [];
    signIn = says(403);
    assert.equal((await ask("s1")).status, 503);
    assert.deepEqual([heard, asked.length], [[], 1]);
  });

  test("goes out once for anything but writing, and for a terminal's CLI, which tells its own user what it waits for", async () => {
    script = [PAGE];
    for (const [session, path] of [["s1", "/v1/files"], [undefined, "/v1/messages"]] as const) {
      asked = [];
      const { status, headers } = await ask(session, path);
      assert.deepEqual([status, headers["retry-after"], asked.length], [502, "60", 1]);
    }
    assert.deepEqual(heard, []);
  });
});

describe("a session's model socket", () => {
  const dial = (session: string) => {
    const { codex } = auth.current(session)!;
    return new WebSocket(JSON.parse(codex!.config.openai_base_url).replace("https:", "wss:") + "/responses", { ca: readFileSync(codex!.env.CODEX_CA_CERTIFICATE) });
  };

  test("opens once the network is back", async () => {
    script = [CUT, PAGE, says(101)];
    await once(dial("s1"), "open");
    assert.deepEqual(asked.map(({ url }) => url), Array(3).fill("/model/chatgpt/backend-api/codex/responses"));
    assert.deepEqual(heard, ["s1", { stall: "unreachable" }, "s1", { stall: "unreachable" }, "s1"]);
  });

  test("is not dialed again once its harness gave up on it", async () => {
    script = [CUT];
    const ws = dial("s1");
    ws.on("error", () => {});
    while (asked.length === 0) await new Promise((r) => setTimeout(r, 5));
    ws.terminate();
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(asked.length, 1);
  });
});

test("a request is asked again within seconds, and given up before its harness gives up on it", async (t) => {
  const clock = Date.now;
  const started = clock();
  let ahead = 0;
  t.mock.method(Date, "now", () => clock() + ahead);
  const at: number[] = [];
  const lost = new Unreached("no network");
  const given = through(async () => {
    at.push(clock() - started);
    if (at.length === 3) ahead = PATIENCE_MS;
    throw lost;
  }, new AbortController().signal, () => true);
  await assert.rejects(given, lost);
  assert.deepEqual(at.map((ms) => Math.round(ms / 500) * 500), [0, 500, 1_500]);
});
