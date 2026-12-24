import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { type Server, createServer, get } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { afterEach, beforeEach, describe, test } from "node:test";
import { WebSocketServer } from "ws";
import { OwnerChrome } from "../src/companion/ownerchrome.ts";
import type { Page } from "../src/desktop/chrome.ts";
import type { Visit } from "../src/desktop/visits.ts";

const page = (url: string, more: Partial<Page> = {}): Page => ({ url, title: "", status: 200, text: "words", loaded: true, error: null, checking: false, since: 1, ...more });

describe("Chrome on the owner's computer", () => {
  let home: string;
  let there: Server;
  let sockets: WebSocketServer;
  let opened: string[];
  /** What a page shows there at each look, the last one from then on. */
  let looks: Partial<Page>[];
  let lends: ("network" | "chrome")[];
  let here: boolean;
  let guards: number;
  let chrome: OwnerChrome;

  const companion = {
    get lends() {
      return lends;
    },
    has: (what: string) => here && lends.includes(what as "chrome"),
    async open(what: string, target: string) {
      assert.deepEqual([what, target], ["chrome", "devtools"]);
      if (!here) throw new Error("away");
      const socket = connect({ port: (there.address() as AddressInfo).port, host: "127.0.0.1", allowHalfOpen: true });
      await once(socket, "connect");
      return socket;
    },
  };
  const made = () => new OwnerChrome(home, { run: async () => void guards++ }, companion, 0);
  const at = () => (chrome as unknown as { port: { at: number } }).port.at;
  /** What a program that comes for the first time is told. */
  const about = () => new Promise<unknown>((ok, no) => get({ host: "127.0.0.1", port: at(), path: "/json/version", agent: false }, (response) => ok(json(response))).on("error", no));
  const refusedHere = async (url: string): Promise<Visit> => ({ page: page(url, { status: 403 }), way: "refused" });

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "ownerchrome-"));
    [opened, looks, lends, here, guards] = [[], [{}], ["chrome"], true, 0];
    there = createServer((request, response) => response.end(JSON.stringify({ webSocketDebuggerUrl: `ws://${request.headers.host}/` })));
    sockets = new WebSocketServer({ server: there });
    sockets.on("connection", (socket) =>
      socket.on("message", (data) => {
        const { id, method, params } = JSON.parse(String(data)) as { id: number; method: string; params: { url?: string } };
        if (method === "Target.createTarget") opened.push(params.url!);
        const value = method === "Runtime.evaluate" && page(opened.at(-1)!, looks.length > 1 ? looks.shift() : looks[0]);
        socket.send(JSON.stringify({ id, result: value ? { result: { value } } : { targetId: "t", sessionId: "s" } }));
      }),
    );
    await once(there.listen(0, "127.0.0.1"), "listening");
    chrome = made();
  });
  afterEach(() => {
    chrome.close();
    sockets.close();
    there.closeAllConnections();
    there.close();
    rmSync(home, { recursive: true, force: true });
  });

  test("is at a guarded port of this machine for as long as the owner lends it", async () => {
    lends = [];
    await chrome.look();
    assert.equal(guards, 0);
    lends = ["chrome"];
    await chrome.look();
    assert.equal(guards, 1);
    assert.deepEqual(await about(), { webSocketDebuggerUrl: `ws://127.0.0.1:${at()}/` });

    here = false;
    await assert.rejects(about(), { code: "ECONNRESET" });
    lends = [];
    await chrome.look();
    await assert.rejects(about(), { code: "ECONNREFUSED" });
  });

  test("shows the site that turns this machine away, and that site at once from then on", async () => {
    const url = "https://www.shop.com.tw/cart";
    const visit = await chrome.visit(url, () => refusedHere(url));
    assert.deepEqual([visit?.way, visit?.page.status], ["there", 200]);
    chrome.close();
    chrome = made();
    const again = await chrome.visit("https://m.shop.com.tw/", () => assert.fail("it was opened here first"));
    assert.equal(again?.way, "there");
    assert.deepEqual(opened, [url, "https://m.shop.com.tw/"]);
  });

  test("is left alone for a site that lets this machine in", async () => {
    const visit = await chrome.visit("https://example.com/", async () => ({ page: page("https://example.com/"), way: "direct" }));
    assert.equal(visit?.way, "direct");
    assert.deepEqual(opened, []);
  });

  test("shows a site that asks for a person, which one at that computer can answer", async () => {
    const url = "https://www.dcard.tw/f";
    looks = [{ status: 403, checking: true }, { status: 403, checking: true }, { loaded: false }, { checking: true }];
    const visit = await chrome.visit(url, async () => ({ page: page(url, { status: 403, checking: true }), way: "owner" }));
    assert.deepEqual([visit?.way, visit?.page.status, visit?.page.loaded], ["there", 200, true]);
    assert.equal(looks.length, 1);
  });

  test("changes nothing while the owner does not lend it, or is away", async () => {
    const url = "https://www.shop.com/";
    here = false;
    assert.equal((await chrome.visit(url, () => refusedHere(url)))?.way, "refused");
    [here, lends] = [true, ["network"]];
    assert.equal((await chrome.visit(url, () => refusedHere(url)))?.way, "refused");
    assert.deepEqual(opened, []);
  });
});
