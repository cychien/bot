import assert from "node:assert/strict";
import { once } from "node:events";
import { type AddressInfo, type Server, type Socket, connect, createServer } from "node:net";
import { Duplex } from "node:stream";
import { buffer } from "node:stream/consumers";
import { afterEach, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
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
