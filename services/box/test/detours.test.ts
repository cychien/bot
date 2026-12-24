import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, test } from "node:test";
import { runInNewContext } from "node:vm";
import { type WebSocket as ServerSocket, WebSocketServer } from "ws";
import type { Companion } from "../src/companion/companion.ts";
import { siteOf } from "../src/companion/site.ts";
import type { Page } from "../src/desktop/chrome.ts";
import { Detours, script } from "../src/desktop/detours.ts";
import { Visits } from "../src/desktop/visits.ts";

test("a site is what its owner has under a shared domain", () => {
  for (const [host, site] of [
    ["www.reddit.com", "reddit.com"],
    ["reddit.com", "reddit.com"],
    ["old.www.Reddit.com.", "reddit.com"],
    ["www.momoshop.com.tw", "momoshop.com.tw"],
    ["shop.co.uk", "shop.co.uk"],
    ["klook.com", "klook.com"],
    ["go.dev", "go.dev"],
    ["a.go.kr", "a.go.kr"],
    ["www.x.tw", "x.tw"],
    ["com.tw", null],
    ["localhost", null],
    ["printer.local", null],
    ["db.internal", null],
    ["192.168.1.1", null],
    ["2001:db8::1", null],
  ] as const) assert.equal(siteOf(host), site, host);
});

/** Where Chrome goes for a page, by the script that it is given. */
function way(pac: string, host: string): string {
  const dnsDomainIs = (name: string, domain: string) => name.endsWith(domain);
  return runInNewContext(`${pac}; FindProxyForURL("https://${host}/", ${JSON.stringify(host)})`, { dnsDomainIs }) as string;
}

test("Chrome takes the detour for the sites on the list and nothing else", () => {
  const pac = script(["reddit.com", "shop.com.tw"], 9240);
  for (const host of ["reddit.com", "www.reddit.com", "a.b.shop.com.tw"]) assert.equal(way(pac, host), "SOCKS5 127.0.0.1:9240", host);
  for (const host of ["notreddit.com", "reddit.com.evil.example", "redditstatic.com", "com.tw", "127.0.0.1"]) assert.equal(way(pac, host), "DIRECT", host);
});

/** The owner's computer: what it lends, whether it is there, and what it was asked to reach. */
class FakeCompanion {
  lends: string[] = ["network"];
  here = true;
  asked: string[] = [];
  has(): boolean {
    return this.here && this.lends.length > 0;
  }
  async open(_: string, target: string) {
    this.asked.push(target);
    if (!this.here) throw new Error("away");
    return new PassThrough();
  }
}

describe("the detours", () => {
  let home: string;
  let policies: string;
  let did: string[];
  let companion: FakeCompanion;
  let detours: Detours;
  let now: number;

  const file = () => join(policies, "managed", "bucky-detours.json");
  const pac = () => {
    const { ProxySettings: settings } = JSON.parse(readFileSync(file(), "utf8")) as { ProxySettings: { ProxyMode: string; ProxyPacUrl: string } };
    assert.equal(settings.ProxyMode, "pac_script");
    return Buffer.from(settings.ProxyPacUrl.split("base64,")[1]!, "base64").toString();
  };
  /** Does what the machine's `sudo` would. */
  const run = async (_: string, args: string[]) => {
    const [, program, ...rest] = args;
    did.push(program!);
    if (program === "install") {
      const [from, to] = [rest.at(-2)!, rest.at(-1)!];
      copyFileSync(from, to);
      if (rest.includes("-p")) utimesSync(to, statSync(from).atime, statSync(from).mtime);
    }
    if (program === "mv") renameSync(rest[0]!, rest[1]!);
    if (program === "rm") rmSync(rest.at(-1)!, { force: true });
  };
  const made = () => new Detours(home, { run }, companion as unknown as Companion, { policies, port: 0, takenMs: 1, now: () => now });
  const dial = async (host: string) => {
    const [, port] = /127\.0\.0\.1:(\d+)/.exec(way(pac(), "www.reddit.com"))!;
    const socket = connect(Number(port), "127.0.0.1");
    socket.on("error", () => {});
    const said: number[] = [];
    socket.on("data", (bytes: Buffer) => said.push(...bytes));
    socket.write(Buffer.from([5, 1, 0]));
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), Buffer.from(host), Buffer.from([1, 187])]));
    for (let i = 0; i < 200 && said.length < 12; i++) await delay(5);
    socket.destroy();
    return said[3];
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "detours-"));
    policies = join(home, "policies");
    mkdirSync(join(policies, "managed"), { recursive: true });
    did = [];
    now = 1_000_000_000_000;
    companion = new FakeCompanion();
    detours = made();
  });
  afterEach(() => {
    detours.close();
    rmSync(home, { recursive: true, force: true });
  });

  test("start where the owner lends their connection, behind the guard, and tell Chrome nothing until a site needs one", async () => {
    await detours.lent();
    assert.deepEqual(did, ["nft"]);
    assert.equal(existsSync(file()), false);
    await detours.take("reddit.com");
    assert.equal(statSync(file()).mtimeMs, 0, "old enough for Chrome to read it at once");
    assert.equal(way(pac(), "example.com"), "DIRECT");
    assert.equal(await dial("www.reddit.com"), 0);
    assert.deepEqual(companion.asked, ["tcp:www.reddit.com:443"]);
    assert.equal(detours.taken("reddit.com"), true);
  });

  test("lead nowhere but to the sites on the list", async () => {
    await detours.lent();
    await detours.take("reddit.com");
    for (const host of ["example.com", "192.168.1.1", "router.local"]) assert.equal(await dial(host), 1, host);
    assert.deepEqual(companion.asked, []);
  });

  test("stay over a new box, and are gone once the owner lends nothing any more", async () => {
    await detours.lent();
    await detours.take("reddit.com");
    detours.opened("reddit.com");
    detours.close();
    detours = made();
    assert.equal(detours.opens("reddit.com"), true);
    companion.here = false;
    await detours.lent();
    assert.match(way(pac(), "www.reddit.com"), /SOCKS5/);

    companion.lends = [];
    await detours.lent();
    assert.equal(existsSync(file()), false);
    assert.equal(made().has("reddit.com"), false);
  });

  test("leave a site alone for a day that also refused the owner's connection", async () => {
    await detours.lent();
    await detours.take("reddit.com");
    await detours.leave("reddit.com");
    assert.equal(existsSync(file()), false);
    assert.equal(detours.barred("reddit.com"), true);
    now += 25 * 60 * 60_000;
    assert.equal(detours.barred("reddit.com"), false);
  });

  describe("on the way of Chrome's pages", () => {
    /** A Chrome that goes where the policy file says, a page at a time, and a web that refuses the machine's address. */
    class FakeChrome {
      readonly server: Server = createServer((_, response) => response.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${this.port}/` })));
      readonly sockets = new WebSocketServer({ server: this.server });
      private client: ServerSocket | null = null;
      private readonly pages = new Map<string, { url: string; attached: boolean; page: Page; how: string }>();
      private clock = 1;
      loads: string[] = [];
      /** What a site answers to the machine, and to the owner's computer. */
      web: Record<string, [number, number]> = {};
      /** How many loads it takes until it hears of a new policy. */
      deaf = 0;
      challenge = false;

      constructor() {
        this.sockets.on("connection", (socket) => {
          this.client = socket;
          socket.on("message", (data) => this.take(JSON.parse(String(data))));
        });
      }

      get port(): number {
        return (this.server.address() as AddressInfo).port;
      }

      private tell(method: string, id: string) {
        const { url, attached } = this.pages.get(id)!;
        this.client?.send(JSON.stringify({ method, params: { targetInfo: { targetId: id, type: "page", url, attached } } }));
      }

      go(id: string, url: string, how = "typed"): void {
        const made = this.pages.has(id);
        this.pages.set(id, { url, attached: this.pages.get(id)?.attached ?? false, page: this.load(url), how });
        this.tell(made ? "Target.targetInfoChanged" : "Target.targetCreated", id);
      }

      private load(url: string): Page {
        this.loads.push(url);
        const { hostname } = new URL(url);
        const told = existsSync(file()) && --this.deaf < 0;
        const detour = told && way(pac(), hostname) !== "DIRECT";
        const [machine, owner] = this.web[hostname] ?? [200, 200];
        const lost = detour && !companion.here;
        if (detour) reached(hostname);
        const status = lost ? null : detour ? owner : machine;
        return { url: lost ? "chrome-error://chromewebdata/" : url, title: "", status, text: "words", loaded: true, error: lost ? "ERR_SOCKS_CONNECTION_FAILED" : null, checking: this.challenge && detour, since: ++this.clock };
      }

      private take({ id, method, params, sessionId }: { id: number; method: string; params: { targetId?: string }; sessionId?: string }): void {
        const tab = params.targetId ?? sessionId?.slice(2);
        const answer = (result: object) => this.client!.send(JSON.stringify({ id, result }));
        if (method === "Target.setDiscoverTargets") for (const at of this.pages.keys()) this.tell("Target.targetCreated", at);
        if (method === "Target.attachToTarget" || method === "Target.detachFromTarget") {
          const at = tab ?? (params as { sessionId: string }).sessionId.slice(2);
          this.pages.get(at)!.attached = method === "Target.attachToTarget";
          this.tell("Target.targetInfoChanged", at);
          return answer({ sessionId: `s-${at}` });
        }
        if (method === "Runtime.evaluate") return answer({ result: { value: this.pages.get(tab!)!.page } });
        if (method === "Page.getNavigationHistory") return answer({ currentIndex: 1, entries: [{ transitionType: "typed" }, { transitionType: this.pages.get(tab!)!.how }] });
        if (method === "Page.reload") {
          this.go(tab!, this.pages.get(tab!)!.url);
        }
        answer({});
      }
    }

    /** Chrome came to the proxy for a page of this host. */
    const reached = (host: string) => (detours as unknown as { came: Set<string> }).came.add(siteOf(host)!);
    let chrome: FakeChrome;
    let visits: Visits;
    let waiting: (string | null)[];

    beforeEach(async () => {
      chrome = new FakeChrome();
      await new Promise<void>((ok) => chrome.server.listen(0, "127.0.0.1", ok));
      await detours.lent();
      visits = new Visits(chrome.port, companion as unknown as Companion, detours);
      waiting = [];
      visits.waiting = (site) => site !== (waiting.at(-1) ?? null) && waiting.push(site);
      await visits.look();
    });
    afterEach(async () => {
      visits.close();
      chrome.sockets.close();
      chrome.server.closeAllConnections();
      await new Promise((ok) => chrome.server.close(ok));
    });
    const became = async (id: string, page: Page | null = null) => {
      await delay(10);
      const visit = await visits.open(async () => ({ id, page }));
      return visit && [visit.way, visit.page.status];
    };

    test("one that is let in stays as it is", async () => {
      chrome.go("a", "https://example.com/");
      assert.deepEqual(await became("a"), ["direct", 200]);
      assert.deepEqual(chrome.loads, ["https://example.com/"]);
    });

    test("one that is refused loads again through the owner's computer, and its site stays there", async () => {
      chrome.web = { "www.reddit.com": [403, 200] };
      chrome.go("a", "https://www.reddit.com/r/taiwan/");
      assert.deepEqual(await became("a"), ["owner", 200]);
      assert.equal(chrome.loads.length, 2);
      assert.equal(detours.opens("reddit.com"), true);

      chrome.web = { "www.reddit.com": [200, 403] };
      chrome.go("a", "https://www.reddit.com/r/private/");
      assert.deepEqual(await became("a"), ["owner", 403]);
      assert.equal(detours.has("reddit.com"), true);
      assert.equal(chrome.loads.length, 3);
    });

    test("one is tried again while Chrome has not heard of the detour", async () => {
      chrome.web = { "www.reddit.com": [403, 200] };
      chrome.deaf = 2;
      chrome.go("a", "https://www.reddit.com/");
      assert.deepEqual(await became("a"), ["owner", 200]);
      assert.equal(chrome.loads.length, 4);
    });

    test("one that is refused there too is left alone, and so is its site for a while", async () => {
      chrome.web = { "www.reddit.com": [403, 403] };
      chrome.go("a", "https://www.reddit.com/");
      assert.deepEqual(await became("a"), ["refused", 403]);
      assert.equal(detours.has("reddit.com"), false);
      const { length } = chrome.loads;
      chrome.go("a", "https://www.reddit.com/again");
      assert.deepEqual(await became("a"), ["refused", 403]);
      assert.equal(chrome.loads.length, length + 1);
    });

    test("one that wants to see a person through the owner's computer stays there for them", async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
      chrome.web = { "www.shop.com": [403, 403] };
      chrome.challenge = true;
      chrome.go("a", "https://www.shop.com/");
      const end = became("a");
      for (let i = 0; i < 20; i++) {
        await delay(20);
        t.mock.timers.setTime(1_000 + i * 1_000);
      }
      assert.deepEqual(await end, ["owner", 403]);
      assert.equal(detours.has("shop.com"), true);
      assert.equal(detours.opens("shop.com"), false);
    });

    test("one waits while that computer is away, and loads once it is back", async () => {
      chrome.web = { "www.reddit.com": [403, 200], "www.medium.com": [403, 200] };
      companion.here = false;
      chrome.go("a", "https://www.reddit.com/");
      assert.deepEqual(await became("a"), ["away", 403]);
      assert.deepEqual(waiting, ["reddit.com"]);
      companion.here = true;
      visits.lent();
      assert.deepEqual(await became("a"), ["owner", 200]);
      assert.deepEqual(waiting, ["reddit.com", null]);

      companion.here = false;
      chrome.go("b", "https://www.reddit.com/later");
      assert.deepEqual(await became("b"), ["away", null]);
      assert.deepEqual(waiting.at(-1), "reddit.com");
      companion.here = true;
      visits.lent();
      assert.deepEqual(await became("b"), ["owner", 200]);
      assert.deepEqual(waiting.at(-1), null);
    });

    test("several of one site, refused at the same time, all load again and prove it once", async () => {
      chrome.web = { "www.reddit.com": [403, 200] };
      for (const id of ["a", "b", "c"]) chrome.go(id, `https://www.reddit.com/${id}`);
      assert.deepEqual(await Promise.all([became("a"), became("b"), became("c")]), [["owner", 200], ["owner", 200], ["owner", 200]]);
      assert.equal(detours.opens("reddit.com"), true);
      assert.equal(chrome.loads.length, 6);
    });

    test("one that a form led to is not sent again, though its site gets the detour", async () => {
      chrome.web = { "www.shop.com": [403, 200] };
      chrome.go("a", "https://www.shop.com/pay", "form_submit");
      assert.deepEqual(await became("a"), ["refused", 403]);
      assert.equal(chrome.loads.length, 1);
      assert.equal(detours.has("shop.com"), true);
    });

    test("nothing is watched where the owner lends no connection", async () => {
      companion.lends = [];
      await visits.look();
      for (let i = 0; i < 100 && visits.connections > 0; i++) await delay(5);
      assert.equal(visits.connections, 0);
      const page = { url: "https://www.reddit.com/", status: 403 } as Page;
      assert.deepEqual(await became("a", page), ["direct", 403]);
    });
  });
});
