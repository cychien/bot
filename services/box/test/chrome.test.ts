import assert from "node:assert/strict";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, test } from "node:test";
import { WebSocketServer } from "ws";
import { type Page, opened, tabs, tidy } from "../src/desktop/chrome.ts";

describe("Chrome", () => {
  const BLANK: Page = { url: "about:blank", title: "", status: null, text: "", loaded: false, error: null, checking: false, since: 1 };
  const SHOP: Page = { url: "https://shop.example/", title: "Shop", status: 200, text: "Welcome", loaded: true, error: null, checking: false, since: 2 };
  let server: Server;
  let sockets: WebSocketServer;
  let port: number;
  let open: string[];
  /** What the new tab shows each time it is asked, the last one for good. Null while it does not answer. */
  let shown: (Page | null)[];

  beforeEach(async () => {
    open = ["old"];
    shown = [];
    server = createServer(({ url }, response) => {
      const closed = /^\/json\/close\/(.+)$/.exec(url!)?.[1];
      open = open.filter((id) => id !== closed);
      const listed = open.map((id) => ({ id, type: "page", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/${id}` }));
      response.end(JSON.stringify([{ id: "worker", type: "service_worker" }, ...listed]));
    });
    sockets = new WebSocketServer({ server });
    sockets.on("connection", (socket, { url }) => {
      assert.equal(url, "/new");
      socket.on("message", (message) => {
        const { id, method } = JSON.parse(String(message));
        assert.equal(method, "Runtime.evaluate");
        const page = shown.length > 1 ? shown.shift() : shown[0];
        socket.send(JSON.stringify(page ? { id, result: { result: { value: page } } } : { id, error: { message: "Cannot find default execution context" } }));
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    sockets.close();
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  });

  test("waits for the page of the new tab, which starts blank and moves on", async () => {
    const before = await tabs(port);
    assert.deepEqual(before.map(({ id }) => id), ["old"]);
    shown = [BLANK, { ...SHOP, url: "https://shop.example/en", loaded: false }, null, SHOP];
    setTimeout(() => open.unshift("new"), 20);
    assert.deepEqual(await opened(port, before), { id: "new", page: SHOP });
  });

  test("tells what there is of a page that never finishes loading", async () => {
    const before = await tabs(port);
    open.unshift("new");
    shown = [{ ...SHOP, loaded: false }];
    let now = 0;
    assert.deepEqual(await opened(port, before, () => (now += 1_500)), { id: "new", page: { ...SHOP, loaded: false } });
  });

  test("keeps the eight pages used last", async () => {
    open = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"];
    await tidy(port);
    assert.deepEqual(open, ["1", "2", "3", "4", "5", "6", "7", "8"]);
    await tidy(port);
    assert.equal(open.length, 8);
  });

  test("has no pages while it is not running", async () => {
    const closed = port;
    await new Promise((ok) => server.close(ok));
    assert.deepEqual(await tabs(closed), []);
  });
});
