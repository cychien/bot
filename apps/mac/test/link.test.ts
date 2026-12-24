import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { buffer } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, test } from "node:test";
import { type WebSocket as ServerSocket, WebSocketServer } from "ws";
import { type Asked, Mux } from "../../../services/box/src/companion/mux.ts";
import type { Notice } from "../../../services/chat/src/computerwire.ts";
import { type Lent, COMPANION_PING, COMPANION_PONG } from "../../../services/chat/src/wire.ts";
import { ComputerLink } from "../src/link.ts";

const ID = "11111111-2222-4333-8444-555555555555";
const bot = { key: "brew-m1x2y3", id: "brew", name: "Brew" };

describe("this computer's link to the Desk", () => {
  let desk: WebSocketServer;
  let came: { path: string; cookie: string | undefined; origin: string | undefined; socket: ServerSocket; got: (string | Buffer)[]; closed: number | null }[];
  let session: string | null;
  let lends: Lent[];
  let ready: boolean;
  let asked: unknown[];
  let notices: Notice[];
  let forgotten: number;
  let link: ComputerLink;

  const until = async (check: () => unknown, what: string) => {
    for (let i = 0; i < 400 && !check(); i++) await delay(5);
    assert.ok(check(), what);
  };
  const says = () => ({ t: "computer", id: ID, name: "Studio", lends, ready });

  beforeEach(async () => {
    came = [];
    [session, lends, ready, asked, notices, forgotten] = ["__Host-session=cs_1", ["network"], true, [], [], 0];
    desk = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    desk.on("connection", (socket, { url, headers }) => {
      const visitor: (typeof came)[number] = { path: url!, cookie: headers.cookie, origin: headers.origin, socket, got: [], closed: null };
      socket.on("message", (data, binary) => visitor.got.push(binary ? (data as Buffer) : data.toString()));
      socket.on("close", (code) => (visitor.closed = code));
      came.push(visitor);
    });
    await once(desk, "listening");
    link = new ComputerLink({
      origin: `http://127.0.0.1:${(desk.address() as AddressInfo).port}`,
      session: async () => session,
      says: () => ({ id: ID, name: "Studio", lends, ready }),
      asked: (wants, bot, target, { accept }: Asked) => {
        asked.push([wants, bot, target]);
        const stream = accept();
        stream.pipe(new PassThrough()).pipe(stream);
      },
      notice: (notice) => notices.push(notice),
      forgotten: () => forgotten++,
    });
  });
  afterEach(() => {
    link.stop();
    for (const client of desk.clients) client.terminate();
    desk.close();
  });
  const connected = async () => {
    link.start();
    await until(() => came[0]?.got.length, "it says what it lends");
    return came[0]!;
  };

  test("is the signed-in app's, says what it lends, and again on every change", async () => {
    const { path, cookie, origin, got } = await connected();
    assert.deepEqual([path, cookie, origin], ["/v1/client/computer", "__Host-session=cs_1", `http://127.0.0.1:${(desk.address() as AddressInfo).port}`]);
    ready = false;
    link.say();
    await until(() => got.length === 2, "it says it again");
    assert.deepEqual(got.map((said) => JSON.parse(String(said))), [{ ...says(), ready: true }, says()]);
  });

  test("waits for a sign-in, comes back when it was lost, and not once it was signed out", async () => {
    session = null;
    link.start();
    await delay(30);
    assert.equal(came.length, 0);
    session = "__Host-session=cs_1";
    link.start();
    await until(() => came.length === 1, "it dials once signed in");
    came[0]!.socket.terminate();
    await until(() => came.length === 2, "it dials again");
    await until(() => came[1]!.got.length === 1, "it says what it lends again");
    came[1]!.socket.close(1008, "signed out");
    await delay(1_200);
    assert.equal(came.length, 2);
  });

  test("brings notices, and hears that the owner had it forgotten", async () => {
    const { socket } = await connected();
    const notice = { bot: "brew", title: "Brew", body: "The site is up.", url: "/bots/brew" };
    socket.send(JSON.stringify({ t: "notice", ...notice }));
    socket.send(JSON.stringify({ t: "forgotten" }));
    await until(() => forgotten, "it hears");
    assert.deepEqual(notices, [{ t: "notice", ...notice }]);
  });

  test("lets a bot's machine come through a socket of its own, for as long as the owner lends", async () => {
    const { socket } = await connected();
    socket.send(JSON.stringify({ t: "companion", ticket: "tc_1", wants: "network", bot }));
    await until(() => came.length === 2, "it dials the ticket");
    const companion = came[1]!;
    assert.deepEqual([companion.path, companion.cookie], ["/v1/client/companion/tc_1", "__Host-session=cs_1"]);

    const machine = new Mux((message) => companion.socket.send(message));
    companion.socket.on("message", (data, binary) => binary && machine.receive(data as Buffer));
    companion.socket.send(COMPANION_PING);
    const stream = await machine.open("tcp:www.example.com:443");
    stream.end("hello");
    assert.equal((await buffer(stream)).toString(), "hello");
    assert.deepEqual(asked, [["network", bot, "tcp:www.example.com:443"]]);
    assert.equal(companion.got.includes(COMPANION_PONG), true);

    lends = [];
    link.say();
    await until(() => companion.closed === 1000, "it ends");
    socket.send(JSON.stringify({ t: "companion", ticket: "tc_2", wants: "network", bot }));
    await delay(50);
    assert.equal(came.length, 2);
  });

  test("ends only what the owner lends no more", async () => {
    lends = ["network", "chrome"];
    const { socket } = await connected();
    for (const wants of ["network", "chrome"]) socket.send(JSON.stringify({ t: "companion", ticket: `tc_${wants}`, wants, bot }));
    await until(() => came.length === 3, "both come");
    const [network, chrome] = ["network", "chrome"].map((wants) => came.find(({ path }) => path.endsWith(wants))!);
    lends = ["chrome"];
    link.say();
    await until(() => network!.closed === 1000, "the one ends");
    assert.equal(chrome!.closed, null);
    ready = false;
    link.say();
    await until(() => chrome!.closed === 1000, "the other ends as well while nothing can be had");
  });
});
