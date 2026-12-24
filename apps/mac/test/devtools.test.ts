import assert from "node:assert/strict";
import { once } from "node:events";
import { get, request } from "node:http";
import { type AddressInfo, type Server, createServer } from "node:net";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { DevTools } from "../src/devtools.ts";
import { FakeChrome } from "./fake-chrome.ts";

const SITE = { targetId: "A1", type: "page", url: "https://example.com/" };
const SETTINGS = { targetId: "B2", type: "page", url: "chrome://settings/" };

describe("the DevTools of a bot's Chrome, as the bot's machine has them", () => {
  let chrome: FakeChrome;
  let devtools: DevTools;
  let machine: Server;
  let clients: WebSocket[];

  beforeEach(async () => {
    clients = [];
    chrome = await new FakeChrome([SITE, SETTINGS]).listen();
    devtools = (await DevTools.of(chrome.port))!;
    machine = createServer((socket) => devtools.take(socket));
    await once(machine.listen(0, "127.0.0.1"), "listening");
  });
  afterEach(() => {
    for (const client of clients) client.terminate();
    devtools.close();
    machine.close();
    chrome.close();
  });

  const at = () => (machine.address() as AddressInfo).port;
  const ask = (path: string, { method = "GET", headers = {} } = {}) =>
    new Promise<{ status: number; body: string }>((ok, no) => request({ host: "127.0.0.1", port: at(), path, method, headers, agent: false }, async (response) => ok({ status: response.statusCode!, body: await text(response) })).on("error", no).end());
  /** A program's conversation: what it is answered, and what it hears. */
  const connect = async (path = "/devtools/browser/b") => {
    const socket = new WebSocket(`ws://127.0.0.1:${at()}${path}`);
    clients.push(socket);
    const heard: { id?: number; method?: string; result?: Record<string, unknown>; error?: { message: string }; sessionId?: string }[] = [];
    socket.on("message", (data) => heard.push(JSON.parse(String(data))));
    await once(socket, "open");
    let last = 0;
    const call = async (method: string, params: object = {}, sessionId?: string) => {
      const id = ++last;
      socket.send(JSON.stringify({ id, method, params, sessionId }));
      for (let i = 0; i < 400; i++) {
        const answer = heard.find((message) => message.id === id);
        if (answer) return answer;
        await delay(5);
      }
      throw new Error(`no answer to ${method}`);
    };
    return { heard, call };
  };
  const reached = (path = "/devtools/browser/b") => chrome.said.filter((said) => said.path === path).map(({ method, sessionId }) => (sessionId ? `${sessionId} ${method}` : method));

  test("are at the address that the program came to, and know of websites alone", async () => {
    const version = JSON.parse((await ask("/json/version/")).body) as { webSocketDebuggerUrl: string };
    assert.equal(version.webSocketDebuggerUrl, `ws://127.0.0.1:${at()}/devtools/browser/b`);
    const pages = JSON.parse((await ask("/json/list")).body) as { id: string; webSocketDebuggerUrl: string }[];
    assert.deepEqual(pages.map(({ id, webSocketDebuggerUrl }) => [id, webSocketDebuggerUrl]), [["A1", `ws://127.0.0.1:${at()}/devtools/page/A1`]]);
  });

  test("are for programs, not for a website that the machine's own browser shows", async () => {
    assert.equal((await ask("/json/list", { headers: { host: "rebound.example" } })).status, 403);
    assert.equal((await ask("/json/list", { headers: { origin: "https://evil.example" } })).status, 403);
    const socket = new WebSocket(`ws://127.0.0.1:${at()}/devtools/browser/b`, { origin: "https://evil.example" });
    const [, response] = (await once(socket, "unexpected-response")) as [unknown, { statusCode: number }];
    assert.equal(response.statusCode, 403);
  });

  test("open, bring up and close pages by their plain addresses", async () => {
    chrome.answers["Target.createTarget"] = { targetId: "A1" };
    const opened = await ask("/json/new?https://example.com/%3Fa=1", { method: "PUT" });
    assert.equal((JSON.parse(opened.body) as { id: string }).id, "A1");
    assert.deepEqual(chrome.said.find(({ method }) => method === "Target.createTarget")?.params, { url: "https://example.com/?a=1", focus: false });
    assert.equal((await ask("/json/new?file:///etc/hosts", { method: "PUT" })).status, 403);
    assert.equal((await ask("/json/close/A1")).status, 200);
    for (const path of ["/json/close/B2", "/json/activate/B2", "/json/close/C3", "/elsewhere"]) assert.equal((await ask(path)).status, 404, path);
    assert.deepEqual(chrome.said.filter(({ method }) => method === "Target.closeTarget").map(({ params }) => params), [{ targetId: "A1" }]);
  });

  test("carry what a bot may ask, answer what is settled, and say why not to the rest", async () => {
    const { call } = await connect();
    chrome.answers["Browser.getVersion"] = { product: "Chrome/1" };
    assert.deepEqual(await call("Browser.getVersion"), { id: 1, result: { product: "Chrome/1" } });
    assert.deepEqual(await call("Browser.setDownloadBehavior", { behavior: "allow" }), { id: 2, result: {} });
    assert.match((await call("Browser.grantPermissions")).error!.message, /not available/);
    assert.match((await call("Runtime.evaluate", {}, "S0")).error!.message, /not found/);
    assert.deepEqual(reached(), ["Target.setDiscoverTargets", "Browser.setDownloadBehavior", "Browser.getVersion"].sort((a, b) => Number(b === "Browser.setDownloadBehavior") - Number(a === "Browser.setDownloadBehavior")));
  });

  test("have a page work as if it were in front, and nothing of that reaches the bot", async () => {
    const { heard, call } = await connect();
    const { result } = await call("Target.attachToTarget", { targetId: "A1", flatten: true });
    assert.deepEqual(result, { sessionId: "SA1" });
    await call("Runtime.evaluate", { expression: "1" }, "SA1");
    const own = ["Emulation.setFocusEmulationEnabled", "Page.setInterceptFileChooserDialog", "WebAuthn.enable"].map((method) => `SA1 ${method}`);
    assert.deepEqual(reached().slice(-4), [...own, "SA1 Runtime.evaluate"]);
    assert.deepEqual(heard.map(({ id, method }) => id ?? method), ["Target.attachedToTarget", 1, 2]);

    await (await connect("/devtools/page/A1")).call("Runtime.evaluate", { expression: "1" });
    assert.deepEqual(reached("/devtools/page/A1").at(-1), "Runtime.evaluate");
    assert.equal(reached("/devtools/page/A1").length, 4);
  });

  test("hide all that is not a website, and let go of it where Chrome attached the bot to it", async () => {
    const { heard, call } = await connect();
    const { result } = await call("Target.getTargets");
    assert.deepEqual((result!.targetInfos as { url: string }[]).map(({ url }) => url), [SITE.url]);
    assert.match((await call("Target.attachToTarget", { targetId: "B2", flatten: true })).error!.message, /not a website/);
    await assert.rejects(connect("/devtools/page/B2"));

    await call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    heard.length = 0;
    const extension = { targetId: "C3", type: "service_worker", url: "chrome-extension://a/b.js" };
    chrome.become(extension);
    chrome.tell("Target.attachedToTarget", { sessionId: "SC3", targetInfo: extension, waitingForDebugger: true });
    chrome.tell("Target.detachedFromTarget", { sessionId: "SC3" });
    chrome.become({ targetId: "D4", type: "page", url: "" });
    for (let i = 0; i < 200 && heard.length === 0; i++) await delay(5);
    assert.deepEqual(heard.map(({ method }) => method), ["Target.targetCreated"]);
    assert.deepEqual(reached().slice(-2), ["SC3 Runtime.runIfWaitingForDebugger", "Target.detachFromTarget"]);
  });

  test("say no more of a page once the owner opened something else than a website in it", async () => {
    const { heard, call } = await connect();
    await call("Target.attachToTarget", { targetId: "A1", flatten: true });
    chrome.tell("Page.frameNavigated", { frame: 1 }, "SA1");
    chrome.become({ ...SITE, url: "file:///Users/owner/secret.txt" });
    await delay(20);
    heard.length = 0;
    chrome.tell("Page.screencastFrame", { data: "secret" }, "SA1");
    assert.match((await call("Runtime.evaluate", { expression: "document.body.innerText" }, "SA1")).error!.message, /not a website/);
    assert.deepEqual(heard.map(({ id, method }) => id ?? method), [2]);
    chrome.become(SITE);
    await delay(20);
    assert.ok((await call("Runtime.evaluate", { expression: "1" }, "SA1")).result);
  });

  test("bring a page before others once, for each time takes the window of the owner's programs as well", async () => {
    const { call } = await connect();
    await call("Target.attachToTarget", { targetId: "A1", flatten: true });
    for (let i = 0; i < 3; i++) await call("Page.bringToFront", {}, "SA1");
    assert.equal(reached().filter((said) => said.endsWith("Page.bringToFront")).length, 1);
  });

  describe("show the owner", () => {
    const FRAME = { targetId: "F9", type: "iframe", url: "https://frame.example/" };
    const NEW = { targetId: "C3", type: "page", url: "https://example.org/new" };
    const shown = () => chrome.said.filter(({ method }) => method === "Target.activateTarget").map(({ params }) => params!.targetId);

    test("the page that the bot is at, which a library's looks at every other one do not change", async () => {
      const { call } = await connect();
      chrome.answers["Target.createTarget"] = { targetId: "C3" };
      await call("Target.createTarget", { url: NEW.url });
      chrome.become(NEW);
      for (const targetId of ["A1", "C3"]) await call("Target.attachToTarget", { targetId, flatten: true });
      await call("Runtime.evaluate", { expression: "document.title" }, "SA1");
      await devtools.present();
      assert.equal(devtools.page, NEW.url);
      await call("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }, "SA1");
      await devtools.present();
      assert.deepEqual(shown(), ["C3", "A1"]);
      chrome.become({ ...SITE, url: "https://example.com/next" });
      chrome.tell("Target.targetDestroyed", { targetId: "A1" });
      await delay(20);
      assert.equal(devtools.page, "https://example.com/next");
    });

    test("no frame of it", async () => {
      const { call } = await connect();
      chrome.become(FRAME);
      for (const targetId of ["A1", "F9"]) await call("Target.attachToTarget", { targetId, flatten: true });
      await call("Page.navigate", { url: SITE.url }, "SA1");
      await call("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }, "SF9");
      await devtools.present();
      assert.deepEqual(shown(), ["A1"]);
    });

    test("the page that it was at before Chrome ran anew, as soon as Chrome has it back", async () => {
      devtools.close();
      devtools = (await DevTools.of(chrome.port, NEW.url))!;
      const presented = devtools.present();
      await delay(60);
      assert.deepEqual(shown(), []);
      chrome.become(NEW);
      await presented;
      assert.deepEqual(shown(), ["C3"]);
    });

    test("what is there when that page is gone, and a new one when nothing is", async (t) => {
      devtools.close();
      devtools = (await DevTools.of(chrome.port, NEW.url))!;
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
      await devtools.present();
      for (const targetId of ["A1", "B2"]) chrome.tell("Target.targetDestroyed", { targetId });
      await delay(20);
      await devtools.present();
      assert.deepEqual(shown(), []);
      assert.deepEqual(chrome.said.filter(({ method }) => method === "Target.createTarget").map(({ params }) => params), [{ url: "chrome://newtab/" }]);
    });
  });

  test("know when a bot is there", async () => {
    assert.equal(devtools.inUse, false);
    await connect();
    assert.equal(devtools.inUse, true);
    clients[0]!.close();
    for (let i = 0; i < 200 && devtools.inUse; i++) await delay(5);
    assert.equal(devtools.inUse, false);
  });
});

test("there are none where no Chrome is", async () => {
  const chrome = await new FakeChrome().listen();
  const { port } = chrome;
  chrome.close();
  assert.equal(await DevTools.of(port), null);
  await assert.rejects(new Promise((_, no) => get(`http://127.0.0.1:${port}`).on("error", no)));
});
