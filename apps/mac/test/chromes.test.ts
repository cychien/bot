import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { type Server, type Socket, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { duplexPair } from "node:stream";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { Chrome, Copy, endLeft } from "../src/chrome.ts";
import { Chromes } from "../src/chromes.ts";
import { DevTools } from "../src/devtools.ts";

const PROGRAM = "Contents/MacOS/Google Chrome";
const FAKE_CHROME = fileURLToPath(new URL("./fake-chrome.ts", import.meta.url));

/** An app whose program does of Chrome only what this computer sees of it, and writes down how it was started. */
function fakeApp(at: string): string {
  const program = join(at, PROGRAM);
  mkdirSync(dirname(program), { recursive: true });
  const does = async (FAKE_CHROME: string) => {
    const { appendFileSync, rmSync, symlinkSync } = await import("node:fs");
    const args = process.argv.slice(2);
    const [profile, port] = ["user-data-dir", "remote-debugging-port"].map((flag) => args.find((arg) => arg.startsWith(`--${flag}=`))!.split("=")[1]!);
    appendFileSync(`${profile}/started`, `${JSON.stringify(args)}\n`);
    symlinkSync(`host-${process.pid}`, `${profile}/SingletonLock`);
    process.once("SIGTERM", () => {
      rmSync(`${profile}/SingletonLock`);
      process.exit();
    });
    const { FakeChrome } = (await import(FAKE_CHROME)) as typeof import("./fake-chrome.ts");
    await new FakeChrome([{ targetId: "A1", type: "page", url: "https://example.com/" }]).listen(Number(port));
  };
  writeFileSync(program, `#!${process.execPath}\n(${does.toString()})(${JSON.stringify(FAKE_CHROME)})`, { mode: 0o755 });
  return at;
}

const started = (profile: string) => readFileSync(join(profile, "started"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const until = async (holds: () => boolean, what: string) => {
  for (let i = 0; i < 400 && !holds(); i++) await delay(10);
  assert.ok(holds(), what);
};

let folder: string;
beforeEach(() => void (folder = mkdtempSync(join(tmpdir(), "bucky-chromes-"))));
afterEach(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));

describe("a bot's Chrome", () => {
  let app: string;
  let profile: string;
  const start = async () => {
    let pid = 0;
    const chrome = await Chrome.start({ app, profile, name: "Brew", page: null, proxy: 1080, began: (at) => (pid = at) });
    return { chrome, pid };
  };

  beforeEach(() => {
    app = fakeApp(join(folder, "Google Chrome.app"));
    profile = join(folder, "brew");
    mkdirSync(profile);
  });

  test("reaches the internet only through this app, and starts with what no website gets", async () => {
    const { chrome, pid } = await start();
    const [args] = started(profile);
    for (const flag of ["--proxy-server=socks5://127.0.0.1:1080", "--proxy-bypass-list=<-loopback>", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-extensions", "--disable-updater-scheduler", "--disable-features=MacAppCodeSignClone"]) assert.ok(args!.includes(flag), flag);
    const kept = JSON.parse(readFileSync(join(profile, "Default", "Preferences"), "utf8")) as { profile: { name: string; default_content_setting_values: Record<string, number> }; signin: { allowed: boolean }; policy: { url_blocklist: string[] } };
    assert.equal(kept.profile.name, "Brew");
    assert.equal(kept.profile.default_content_setting_values.media_stream_camera, 2);
    assert.equal(kept.signin.allowed, false);
    assert.ok(kept.policy.url_blocklist.includes("file://*"));

    assert.ok(alive(pid));
    await chrome.end();
    await chrome.ended;
    assert.ok(!alive(pid));
  });

  test("comes back with its pages and its own settings, and shows no window before it has any", async () => {
    const first = await start();
    await first.chrome.end();
    const preferences = join(profile, "Default", "Preferences");
    writeFileSync(preferences, "Chrome's own by now");
    mkdirSync(join(profile, "Default", "Sessions"));
    const second = await start();
    await second.chrome.end();
    assert.equal(readFileSync(preferences, "utf8"), "Chrome's own by now");
    assert.deepEqual(started(profile).map((args) => ["--restore-last-session", "--no-startup-window"].map((flag) => args.includes(flag))), [[true, true], [true, false]]);
  });

  test("of a run that was cut off ends before the next, and nothing else does that has its number now", async () => {
    const { pid } = await start();
    await endLeft(profile);
    await until(() => !alive(pid), "it ended");

    symlinkSync(`host-${process.pid}`, join(profile, "SingletonLock"));
    await endLeft(profile);
  });

  test("says so when it does not start", async () => {
    writeFileSync(join(app, PROGRAM), "#!/bin/sh\nexit 1\n");
    await assert.rejects(start(), /Chrome did not start/);
  });
});

test("the bots' Chrome is a copy of the owner's, made anew once theirs is another version", { skip: process.platform !== "darwin" }, async () => {
  const places = [join(folder, "nowhere"), join(folder, "Applications")];
  const own = join(places[1]!, "Google Chrome.app");
  const become = (version: string) => {
    rmSync(own, { recursive: true, force: true });
    const versions = join(own, "Contents/Frameworks/Google Chrome Framework.framework/Versions");
    mkdirSync(join(versions, version), { recursive: true });
    symlinkSync(version, join(versions, "Current"));
    mkdirSync(dirname(join(own, PROGRAM)), { recursive: true });
    writeFileSync(join(own, PROGRAM), `#!/bin/sh\necho ${version} >> "${join(folder, "ran")}"\n`, { mode: 0o755 });
  };
  const copy = new Copy(join(folder, "app"), places);
  assert.equal(copy.installed, null);
  await assert.rejects(copy.make(), /not on this computer/);

  become("1.0");
  assert.equal(copy.installed, own);
  await Promise.all([copy.make(), copy.make()]);
  await copy.make();
  become("2.0");
  await copy.make();
  assert.equal(readFileSync(join(folder, "ran"), "utf8"), "1.0\n2.0\n");
  assert.match(readFileSync(join(copy.path, PROGRAM), "utf8"), /echo 2\.0/);
});

describe("the bots' Chromes", () => {
  const brew = { key: "brew-m1", id: "brew", name: "Brew" };
  const ada = { key: "ada-m2", id: "ada", name: "Ada" };
  let chromes: Chromes;
  let made: number;
  let behind: number[];
  let shown: number | null;
  let front: string[];
  let web: Server;
  let reached: string[];
  let told: string[][];

  /** A connection of a bot's machine, and what became of it. */
  const come = async (bot = brew) => {
    const [near, far] = duplexPair();
    let refused: string | null = null;
    await chromes.asked(bot, { accept: () => far, refuse: (why) => void (refused = why ?? "") });
    return { near, refused: refused as string | null };
  };
  const profile = (key: string) => join(folder, "profiles", key);

  beforeEach(async () => {
    [made, behind, shown, front, reached, told] = [0, [], null, [], [], []];
    web = createServer((socket) => socket.pipe(socket));
    await once(web.listen(0, "127.0.0.1"), "listening");
    const app = fakeApp(join(folder, "Google Chrome.app"));
    chromes = new Chromes({
      folder,
      reach: async (host, port) => {
        reached.push(`${host}:${port}`);
        const socket = connect((web.address() as { port: number }).port, "127.0.0.1");
        await once(socket, "connect");
        return socket;
      },
      front: {
        start: () => void front.push("start"),
        stop: () => void front.push("stop"),
        behind: (pids) => void (behind = pids),
        show: (pid) => void front.push(`show ${pid}`),
        get shown() {
          return shown;
        },
      },
      changed: () => void told.push(chromes.all.map(({ name }) => name).sort()),
      copy: { path: app, installed: "/Applications/Google Chrome.app", make: async () => void made++ },
    });
  });
  afterEach(async () => {
    chromes.end();
    await (chromes as unknown as { ready: Promise<unknown> }).ready;
    web.close();
  });

  test("are there for as long as the owner lends them, one for each bot", async () => {
    assert.equal((await come()).refused, "not allowed");
    chromes.lent(true);
    assert.equal((await come({ key: "../../elsewhere", id: "x", name: "x" })).refused, "not allowed");
    for (const bot of [brew, brew, ada]) assert.equal((await come(bot)).refused, null);
    assert.deepEqual(chromes.open, [brew, ada]);
    assert.deepEqual(told, [["Brew"], ["Ada", "Brew"]]);
    assert.equal(started(profile(brew.key)).length, 1);
    const [one, two] = behind;
    assert.ok(alive(one!) && alive(two!));

    await chromes.show(ada);
    chromes.lent(false);
    assert.deepEqual(front, ["start", `show ${two}`, "stop"]);
    assert.deepEqual([chromes.open, chromes.all], [[], []]);
    await until(() => !alive(one!) && !alive(two!), "both ended");
    assert.equal((await come()).refused, "not allowed");
  });

  test("start again once their bot is back, or its owner wants to see what it left there", async (t) => {
    t.mock.method(DevTools.prototype, "present", async () => void front.push("present"));
    chromes.lent(true);
    await come();
    const closed = async () => {
      process.kill(behind[0]!);
      await until(() => chromes.open.length === 0, "it is gone");
      assert.deepEqual(behind, []);
    };
    await closed();
    assert.equal((await come()).refused, null);
    await closed();
    assert.deepEqual(chromes.all, [brew]);
    await chromes.show(chromes.all[0]!);
    assert.deepEqual(chromes.open, [brew]);
    assert.deepEqual(front.slice(-2), [`show ${behind[0]}`, "present"]);
  });

  test("know which page their bot was at, also after they ran anew without it", async (t) => {
    const of = t.mock.method(DevTools, "of");
    const again = async () => {
      process.kill(behind[0]!);
      await until(() => chromes.open.length === 0, "it is gone");
      await chromes.show(brew);
      return of.mock.calls.at(-1)!.arguments[1];
    };
    chromes.lent(true);
    const { near } = await come();
    const bot = new WebSocket("ws://127.0.0.1/devtools/page/A1", { createConnection: () => near as unknown as Socket });
    await once(bot, "open");
    bot.send(JSON.stringify({ id: 1, method: "Page.navigate", params: { url: "https://example.com/" } }));
    await once(bot, "message");
    assert.deepEqual([await again(), await again()], ["https://example.com/", "https://example.com/"]);
  });

  test("load through the check on where they connect, and stop when the owner's connection is not to be used", async () => {
    chromes.lent(true);
    await come();
    const [args] = started(profile(brew.key));
    const [, port] = /socks5:\/\/127\.0\.0\.1:(\d+)/.exec(args!.join(" "))!;
    const socket = connect(Number(port), "127.0.0.1");
    socket.write(Buffer.from([5, 1, 0]));
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, 11]), Buffer.from("example.com"), Buffer.from([1, 187])]));
    socket.resume();
    await until(() => reached.length === 1, "it was reached");
    assert.deepEqual(reached, ["example.com:443"]);
    const closed = once(socket, "close");
    chromes.pause();
    await closed;
    assert.equal(chromes.open.length, 1);
  });

  test("end once nobody used them for half an hour, and what a bot left is gone after two months", async (t) => {
    const look = () => (chromes as unknown as { look(): Promise<void> }).look();
    const left = join(profile("long-gone"), "bot.json");
    mkdirSync(dirname(left), { recursive: true });
    writeFileSync(left, JSON.stringify({ bot: { key: "long-gone", id: "gone", name: "Gone" }, page: null }));
    utimesSync(left, new Date(0), new Date(0));
    chromes.lent(true);
    const { near } = await come();
    await come(ada);
    await until(() => behind.length === 2, "both run");
    near.destroy();
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 31 * 60_000 });
    shown = behind[1]!;
    await look();
    await until(() => chromes.open.length === 1, "one ended");
    assert.deepEqual(chromes.open, [ada]);

    shown = null;
    t.mock.timers.setTime(Date.now() + 31 * 60_000);
    await look();
    await until(() => chromes.open.length === 0, "the other ended as well");
    await look();
    assert.deepEqual([brew.key, ada.key, "long-gone"].map((key) => existsSync(profile(key))), [true, true, false]);
  });

  test("leave nothing of an account to the next one", async () => {
    chromes.lent(true);
    await come();
    chromes.forget();
    chromes.lent(true);
    await come(ada);
    assert.deepEqual([brew.key, ada.key].map((key) => existsSync(profile(key))), [false, true]);
  });
});
