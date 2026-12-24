import assert from "node:assert/strict";
import { once } from "node:events";
import { type AddressInfo, type Server, connect, createServer } from "node:net";
import type { Duplex } from "node:stream";
import { buffer } from "node:stream/consumers";
import { after, before, describe, test } from "node:test";
import { type Asked, Mux } from "../../../services/box/src/companion/mux.ts";
import { Lender, isPublic } from "../src/lender.ts";

test("the internet is public, and nothing near this computer is", () => {
  for (const address of ["1.1.1.1", "151.101.1.140", "172.15.0.1", "172.32.0.1", "192.167.1.1", "223.255.255.1"]) assert.equal(isPublic(address, []), true, address);
  for (const address of ["10.0.0.1", "127.0.0.1", "0.0.0.0", "100.64.1.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "198.18.0.1", "224.0.0.251", "255.255.255.255", "::1", "2606:4700::1111", "::ffff:10.0.0.1", "example.com", ""]) {
    assert.equal(isPublic(address, []), false, address);
  }
  assert.equal(isPublic("140.112.8.116", ["140.112.0.0/16"]), false);
  assert.equal(isPublic("140.113.8.116", ["140.112.0.0/16"]), true);
});

describe("lending the connection", () => {
  let echo: Server;
  let dialed: { host: string; addresses: string[]; port: number }[];
  let used: [string, number][];

  before(async () => {
    echo = createServer({ allowHalfOpen: true }, (socket) => socket.pipe(socket));
    echo.listen(0, "127.0.0.1");
    await once(echo, "listening");
  });
  after(() => echo.close());

  function lender(names: Record<string, string[]>) {
    dialed = [];
    used = [];
    return new Lender((host, bytes) => used.push([host, bytes]), {
      lookUp: async (host) => {
        if (names[host]) return names[host];
        throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
      },
      dial: async (host, addresses, port) => {
        dialed.push({ host, addresses, port });
        const socket = connect({ port: (echo.address() as AddressInfo).port, host: "127.0.0.1", allowHalfOpen: true });
        await once(socket, "connect");
        return socket;
      },
    });
  }

  /** The far end of a link, as a bot's machine has it. */
  function machine(lender: Lender): Mux {
    const near: Mux = new Mux((message) => setImmediate(() => far.receive(message)));
    const far: Mux = new Mux((message) => setImmediate(() => near.receive(message)), (target, answer: Asked) => void lender.asked(target, answer));
    return near;
  }

  test("carries a connection to a website, and counts it", async () => {
    const mux = machine(lender({ "www.example.com": ["93.184.215.14"] }));
    const stream: Duplex = await mux.open("tcp:www.example.com:443");
    stream.end("hello");
    assert.equal((await buffer(stream)).toString(), "hello");
    assert.deepEqual(dialed, [{ host: "www.example.com", addresses: ["93.184.215.14"], port: 443 }]);
    for (let i = 0; i < 50 && used.length === 0; i++) await new Promise((ok) => setTimeout(ok, 5));
    assert.deepEqual(used, [["www.example.com", 10]]);
    assert.equal(mux.size, 0);
  });

  test("goes nowhere else, whatever a name leads to", async () => {
    const mux = machine(lender({ "router.example": ["192.168.1.1"], "both.example": ["10.0.0.7", "93.184.215.14"], "here.example": ["127.0.0.1"] }));
    for (const target of ["tcp:router.example:443", "tcp:here.example:80", "tcp:www.example.com:22", "tcp:93.184.215.14:443", "tcp:[::1]:443", "udp:www.example.com:443", "unix:/var/run/docker.sock", "tcp:a b:443"]) {
      await assert.rejects(mux.open(target), /not allowed/, target);
    }
    await assert.rejects(mux.open("tcp:gone.example:443"), /ENOTFOUND/);
    assert.deepEqual(dialed, []);
    (await mux.open("tcp:both.example:443")).destroy();
    assert.deepEqual(dialed.map(({ addresses }) => addresses), [["93.184.215.14"]]);
  });
});
