import assert from "node:assert/strict";
import { once } from "node:events";
import { type AddressInfo, type Server, type Socket, connect, createServer } from "node:net";
import { Duplex } from "node:stream";
import { buffer } from "node:stream/consumers";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { type WebSocket as ServerSocket, WebSocketServer } from "ws";
import { COMPANION_PING, COMPANION_PONG, PAIRED } from "../../chat/src/wire.ts";
import { AWAY, Companion, IDLE_MS, QUIET_MS } from "../src/companion/companion.ts";
import { type Asked, Mux } from "../src/companion/mux.ts";
import { socks } from "../src/companion/socks.ts";

const MB = 1 << 20;

/** Two ends of a link. `held` keeps what the near side sends until it is let go. */
function pair(asked: (target: string, answer: Asked) => void) {
  const link = { near: null as unknown as Mux, far: null as unknown as Mux, toNear: 0, toFar: 0 };
  link.near = new Mux((message) => {
    link.toFar += message.length;
    setImmediate(() => link.far.receive(message));
  });
  link.far = new Mux((message) => {
    link.toNear += message.length;
    setImmediate(() => link.near.receive(message));
  }, asked);
  return link;
}

const ended = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 200 && !check(); i++) await delay(5);
  assert.ok(check(), what);
};

describe("Mux", () => {
  test("carries many connections at once, each whole and in order", async () => {
    const link = pair((target, { accept }) => {
      const connection = accept();
      connection.write(`to ${target}: `);
      connection.pipe(connection);
    });
    const answers = await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        const connection = await link.near.open(`tcp:site-${i}.example:443`);
        connection.end(Buffer.alloc(300_000, i));
        return buffer(connection);
      }),
    );
    answers.forEach((answer, i) => assert.ok(answer.equals(Buffer.concat([Buffer.from(`to tcp:site-${i}.example:443: `), Buffer.alloc(300_000, i)]))));
    await ended(() => link.near.size === 0 && link.far.size === 0, "nothing is left of them");
  });

  test("one that nobody reads holds up no other, and no more than its room is sent", async () => {
    const link = pair((_, { accept }) => {
      const connection = accept();
      connection.on("error", () => {});
      connection.end(Buffer.alloc(5 * MB));
    });
    const stalled = await link.near.open("tcp:a:443");
    await delay(30);
    assert.ok(link.toNear < 1.2 * MB, `${link.toNear} bytes are on their way`);
    assert.equal((await buffer(await link.near.open("tcp:b:443"))).length, 5 * MB);
    assert.equal((await buffer(stalled)).length, 5 * MB);
  });

  test("holds back all together before they fill what is between", async () => {
    const link = pair((_, { accept }) => {
      const connection = accept();
      connection.on("error", () => {});
      connection.end(Buffer.alloc(MB));
    });
    const connections = await Promise.all(Array.from({ length: 30 }, () => link.near.open("tcp:a:443")));
    await delay(50);
    assert.ok(link.toNear < 11 * MB, `${link.toNear} bytes are on their way`);
    for (const connection of connections) assert.equal((await buffer(connection)).length, MB);
  });

  test("tells why there is no connection, and ends both sides when one leaves", async () => {
    let far: Duplex | null = null;
    const link = pair((target, answer) => {
      if (target === "tcp:nowhere:443") return answer.refuse("ENOTFOUND");
      far = answer.accept();
      far.on("error", () => {});
    });
    await assert.rejects(link.near.open("tcp:nowhere:443"), { message: "ENOTFOUND" });
    const connection = await link.near.open("tcp:a:443");
    connection.destroy();
    await ended(() => far!.destroyed && link.far.size === 0, "the far side hears of it");

    const other = await link.near.open("tcp:a:443");
    const failed = once(other, "error");
    link.near.end();
    assert.match(String((await failed)[0]), /closed/);
    assert.equal(link.near.size, 0);
  });

  test("drops a connection whose other side does not wait for room", async () => {
    let greedy!: Duplex;
    const near = new Mux(() => {}, (_, { accept }) => (greedy = accept()));
    const message = (kind: number, body: Buffer) => Buffer.concat([Buffer.from([kind, 0, 0, 0, 1]), body]);
    near.receive(message(1, Buffer.from("tcp:a:443")));
    const why = once(greedy, "error");
    for (let i = 0; i < 3; i++) near.receive(message(3, Buffer.alloc(MB / 2)));
    assert.match(String((await why)[0]), /more than there was room for/);
    near.receive(Buffer.from([3]));
  });
});

describe("socks", () => {
  const servers: Server[] = [];
  afterEach(() => servers.splice(0).forEach((server) => server.close()));

  const listen = async (server: Server) => {
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return (server.address() as AddressInfo).port;
  };
  const asks = (host: string, port: number) => Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), Buffer.from(host), Buffer.from([port >> 8, port & 255])]);
  const read = async (socket: Socket, bytes: number) => {
    const got: Buffer[] = [];
    while (Buffer.concat(got).length < bytes) got.push(socket.read() ?? (await once(socket, "readable"), Buffer.alloc(0)));
    return Buffer.concat(got);
  };

  test("connects by name, also when what Chrome says comes in pieces", async () => {
    const echo = await listen(createServer({ allowHalfOpen: true }, (socket) => void socket.pipe(socket)));
    const asked: string[] = [];
    const proxy = await listen(
      socks(async (host, port) => {
        asked.push(`${host}:${port}`);
        return connect(echo, "127.0.0.1");
      }),
    );
    const socket = connect(proxy, "127.0.0.1");
    for (const byte of Buffer.concat([Buffer.from([5, 2, 0, 2]), asks("www.example.com", 443)])) {
      socket.write(Buffer.from([byte]));
      await delay(1);
    }
    assert.deepEqual([...(await read(socket, 12))], [5, 0, 5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    socket.end("hello");
    assert.equal((await buffer(socket)).toString(), "hello");
    assert.deepEqual(asked, ["www.example.com:443"]);
  });

  test("says why it did not, and takes no addresses", async () => {
    const proxy = await listen(
      socks(async (host) => {
        throw new Error(host === "gone.example" ? "ENOTFOUND" : "away");
      }),
    );
    const answer = async (...bytes: Buffer[]) => {
      const socket = connect(proxy, "127.0.0.1");
      socket.write(Buffer.concat([Buffer.from([5, 1, 0]), ...bytes]));
      return [...(await buffer(socket))].slice(2, 4);
    };
    assert.deepEqual(await answer(asks("gone.example", 443)), [5, 4]);
    assert.deepEqual(await answer(asks("other.example", 443)), [5, 1]);
    assert.deepEqual(await answer(Buffer.from([5, 1, 0, 1, 10, 0, 0, 1, 1, 187])), [5, 8]);
    const other = connect(proxy, "127.0.0.1");
    other.write("GET / HTTP/1.1\r\n\r\n");
    assert.equal((await buffer(other)).length, 0);
  });
});

describe("the way to the owner's computer", () => {
  const TICKET = `tc_${"a".repeat(22)}`;
  let now: number;
  let relay: WebSocketServer;
  let asks: string[];
  let dialed: { path: string; auth: string | undefined; socket: ServerSocket; said: string[] }[];
  let companion: Companion;

  beforeEach(async () => {
    now = 1_000_000_000;
    asks = [];
    dialed = [];
    relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    relay.on("connection", (socket, request) => {
      const said: string[] = [];
      const far = new Mux((message) => socket.send(message), (target, { accept, refuse }) => {
        if (target.startsWith("tcp:gone.example")) return refuse("ENOTFOUND");
        const stream = accept();
        stream.pipe(stream);
      });
      socket.on("message", (data, binary) => (binary ? far.receive(data as Buffer) : void said.push(data.toString())));
      dialed.push({ path: request.url!, auth: request.headers.authorization, socket, said });
    });
    await once(relay, "listening");
    const { port } = relay.address() as AddressInfo;
    companion = new Companion({ desk: new URL(`http://127.0.0.1:${port}`), botToken: "bt_1" }, (wants) => asks.push(wants), undefined, () => now);
    companion.told({ lends: ["network"], here: ["network"] });
  });
  afterEach(() => {
    companion.close();
    for (const client of relay.clients) client.terminate();
    relay.close();
  });

  /** The Desk names a ticket, and the owner's computer dials it too. */
  const pair = async () => {
    companion.linked({ t: "companion-link", wants: "network", ticket: TICKET });
    await ended(() => dialed.length > 0, "the box dials");
    dialed.at(-1)!.socket.send(PAIRED);
  };
  const echo = async (stream: Duplex, word: string) => {
    stream.end(word);
    return (await buffer(stream)).toString();
  };

  test("is asked for once, and carries every connection from then on", async () => {
    const both = Promise.all([companion.open("network", "tcp:a.example:443"), companion.open("network", "tcp:b.example:443")]);
    assert.deepEqual(asks, ["network"]);
    await pair();
    const [a, b] = await both;
    assert.deepEqual([await echo(a!, "one"), await echo(b!, "two")], ["one", "two"]);
    await assert.rejects(companion.open("network", "tcp:gone.example:443"), /ENOTFOUND/);
    assert.deepEqual(dialed.map(({ path, auth }) => [path, auth]), [[`/v1/box/companion/${TICKET}`, "Bearer bt_1"]]);
    assert.deepEqual(asks, ["network"]);
  });

  test("is not there while that computer is away, and says so at once", async () => {
    const waits = companion.open("network", "tcp:a.example:443");
    companion.linked({ t: "companion-link", wants: "network", ticket: null });
    await assert.rejects(waits, new RegExp(AWAY));

    companion.told({ lends: ["network"], here: [] });
    await assert.rejects(companion.open("network", "tcp:a.example:443"), new RegExp(AWAY));
    assert.deepEqual(asks, ["network"]);
    assert.equal(companion.has("network"), false);
  });

  test("ends for all it carries when either side does", async () => {
    const opening = companion.open("network", "tcp:a.example:443");
    await pair();
    const stream = await opening;
    const failed = once(stream, "error");
    dialed[0]!.socket.close(4001, "lost");
    assert.match(String(await failed), /closed/);

    const again = companion.open("network", "tcp:a.example:443");
    assert.deepEqual(asks, ["network", "network"]);
    companion.close();
    await assert.rejects(again, new RegExp(AWAY));
  });

  test("ends once it has carried nothing for a while", async () => {
    const opening = companion.open("network", "tcp:a.example:443");
    await pair();
    const stream = await opening;
    now += 10 * IDLE_MS;
    dialed[0]!.socket.send(COMPANION_PONG);
    await delay(20);
    companion.look();
    await echo(stream, "still here");
    await delay(20);
    now += IDLE_MS;
    companion.look();
    await once(dialed[0]!.socket, "close");
  });

  test("asks one that owes an answer whether it is still there, and gives it up when it says nothing", async () => {
    const opening = companion.open("network", "tcp:a.example:443");
    await pair();
    const stream = await opening;
    const { socket, said } = dialed[0]!;
    socket.removeAllListeners("message");
    socket.on("message", (data, binary) => !binary && said.push(data.toString()));
    now += 1;
    stream.write("anyone?");
    companion.look();
    assert.deepEqual(said, []);
    now += QUIET_MS;
    companion.look();
    companion.look();
    await ended(() => said.length > 0, "it is asked");
    socket.send(COMPANION_PONG);
    await delay(20);
    companion.look();

    now += 1;
    stream.write("anyone now?");
    now += QUIET_MS;
    companion.look();
    await ended(() => said.length > 1, "it is asked again");
    assert.deepEqual(said, [COMPANION_PING, COMPANION_PING]);
    const failed = once(stream, "error");
    now += QUIET_MS;
    companion.look();
    assert.match(String(await failed), /closed/);
  });
});
