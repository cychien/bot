import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ASKED_MS, CDP_PORT, Desktop, KEEP_MS, driven, guard } from "../src/desktop/desktop.ts";
import { FakeSystem } from "./desktop.ts";

describe("Desktop", () => {
  let home: string;
  let system: FakeSystem;
  let now: number;
  let desktop: Desktop;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "desktop-"));
    system = new FakeSystem(join(home, "tmp"));
    now = 1_000_000_000;
    desktop = new Desktop(home, system, () => now);
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test("installs what is missing, guards the display, and starts it once", async () => {
    system.installedAt = null;
    await Promise.all([desktop.start(), desktop.start()]);
    await desktop.start();
    const ran = system.did.map((d) => d[0]);
    assert.equal(ran.filter((p) => p === "sh").length, 1);
    assert.deepEqual(system.launched(), ["Xvnc", "openbox", "tint2"]);
    assert.ok(ran.indexOf("nft") < ran.indexOf("Xvnc"), "the port is guarded before anything listens on it");
    const display = system.did.find(([p]) => p === "Xvnc")!;
    for (const flag of ["-auth", "-nolisten", "-UseBlacklist=0", "-AcceptCutText=0", "-SendCutText=0"]) assert.ok(display.includes(flag), flag);
  });

  test("installs what is missing ahead of its first use, and a start then waits for that same install", async () => {
    system.installedAt = null;
    desktop.prepare();
    desktop.prepare();
    await desktop.start();
    desktop.prepare();
    assert.equal(system.did.filter(([p]) => p === "sh").length, 1);
    assert.deepEqual(system.launched(), ["Xvnc", "openbox", "tint2"]);
  });

  test("after an install that failed, prepares again an hour later, and a start tries at once", async () => {
    const installs = () => system.did.filter(([p]) => p === "sh").length;
    system.installedAt = null;
    system.fails = (args) => args.some((arg) => arg.endsWith("install.sh"));
    desktop.prepare();
    await new Promise(setImmediate);
    desktop.prepare();
    assert.equal(installs(), 1);

    now += 60 * 60_000;
    desktop.prepare();
    await new Promise(setImmediate);
    assert.equal(installs(), 2);

    system.fails = () => false;
    await desktop.start();
    assert.equal(installs(), 3);
  });

  test("starts over a display that an earlier start left half done, and leaves a whole one alone", async () => {
    await desktop.start();
    writeFileSync(join(home, "tmp", ".X10-lock"), "      4242\n");
    await desktop.start();
    assert.deepEqual([system.ended, system.launched()], [[], ["Xvnc", "openbox", "tint2"]]);

    system.fails = (args) => args[0] === "q";
    await desktop.start();
    assert.deepEqual([system.ended, system.launched().slice(3)], [[4242], ["Xvnc", "openbox", "tint2"]]);
  });

  test("brings its programs up to date after a week, once the display is there to use", async () => {
    const week = 7 * 24 * 60 * 60_000;
    system.installedAt = now - week;
    await desktop.start();
    assert.ok(!system.did.some(([p]) => p === "sh"));

    const older = new FakeSystem(join(home, "tmp"));
    older.installedAt = now - week - 1;
    await new Desktop(home, older, () => now).start();
    assert.deepEqual(older.did.map((d) => d[0]).slice(-2), ["tint2", "sh"]);
  });

  test("gives programs none of the box's environment, and the owner's timezone", async () => {
    process.env.BOX_TEST_SECRET = "secret";
    desktop.timezone = "Asia/Taipei";
    await desktop.browse("https://example.com/");
    delete process.env.BOX_TEST_SECRET;
    const chrome = system.did.find(([p]) => p === "google-chrome-stable")!;
    assert.equal(chrome.at(-1), "https://example.com/");
    assert.deepEqual(Object.keys(system.environment).sort(), ["DISPLAY", "HOME", "LANG", "PATH", "TZ"]);
    assert.equal(system.environment.TZ, "Asia/Taipei");
  });

  test("has Chrome open its last pages again, and keeps what else its profile says", async () => {
    const folder = join(home, ".config", "bucky-browser", "Default");
    const file = join(folder, "Preferences");
    const saved = () => JSON.parse(readFileSync(file, "utf8"));
    await desktop.start();
    assert.deepEqual(saved(), { session: { restore_on_startup: 1 } });

    const again = () => new Desktop(home, new FakeSystem(join(home, "tmp")), () => now).start();
    writeFileSync(file, JSON.stringify({ zoom: 2, session: { urls: ["a"] } }));
    symlinkSync("machine-4242", join(home, ".config", "bucky-browser", "SingletonLock"));
    await again();
    assert.deepEqual(saved(), { zoom: 2, session: { urls: ["a"], restore_on_startup: 1 } });

    writeFileSync(file, JSON.stringify({ session: { restore_on_startup: 5 } }));
    await again();
    assert.deepEqual(saved(), { session: { restore_on_startup: 5 } });
  });

  test("opens a page and tells what it shows", async () => {
    system.page = { url: "https://example.com/", title: "Example", status: 403, text: "Blocked", loaded: true };
    assert.deepEqual(await desktop.browse("https://example.com/"), system.page);
    assert.deepEqual(system.did.at(-1), ["tidy"]);
  });

  test("welcomes the owner with Chrome once, unless the bot has the desktop", async () => {
    await Promise.all([desktop.welcome(), desktop.welcome()]);
    await desktop.welcome();
    assert.equal(system.launched().filter((p) => p === "google-chrome-stable").length, 1);

    const taken = new FakeSystem(join(home, "tmp"));
    const other = new Desktop(home, taken, () => now);
    await other.start();
    other.taken();
    await other.welcome();
    assert.ok(!taken.launched().includes("google-chrome-stable"));
  });

  test("fits a device, tries again after a failure, and leaves no old size behind", async () => {
    await desktop.start();
    system.did = [];
    system.fails = (args) => args.includes("--mode");
    await assert.rejects(desktop.resize({ width: 500, height: 900 }));
    system.fails = () => false;
    await desktop.resize({ width: 500, height: 900 });
    await desktop.resize({ width: 500, height: 900 });
    await desktop.resize({ width: 1280, height: 800 });
    const modes = system.did.filter(([p, ...args]) => p === "xrandr" && (args.includes("--mode") || args.includes("--rmmode"))).map((d) => d.slice(-1)[0]);
    assert.deepEqual(modes, ["500x900", "500x900", "1280x800", "500x900"]);
  });

  test("types through the clipboard", async () => {
    await desktop.type("你好");
    assert.deepEqual(system.did, [["lend", "你好"], ["xdotool", "key", "shift+Insert"]]);
  });

  test("ends before a sleep once nobody has used it for a while, and waits a day for the owner it asked", async () => {
    await desktop.start();
    mkdirSync(join(home, ".config", "bucky-browser"), { recursive: true });
    symlinkSync("machine-4242", join(home, ".config", "bucky-browser", "SingletonLock"));
    writeFileSync(join(system.tmp, ".X10-lock"), "      4141\n");
    const rests = async (after: number) => {
      now += after;
      system.ended = [];
      await desktop.rest();
      return system.ended;
    };
    assert.deepEqual(await rests(KEEP_MS - 1), []);
    desktop.asked();
    assert.deepEqual(await rests(ASKED_MS - 1), []);
    desktop.left();
    assert.deepEqual(await rests(KEEP_MS - 1), []);
    assert.deepEqual(await rests(1), [4242, 4141]);
  });

  test("a display that is off needs no rest", async () => {
    now += KEEP_MS;
    await desktop.rest();
    assert.deepEqual(system.ended, []);
  });
});

test("the kernel keeps other users off Chrome's debugging port", () => {
  assert.match(guard(1000), new RegExp(`tcp dport ${CDP_PORT} meta skuid != 1000 reject`));
});

test("reads from the table of connections whether a program drives Chrome", () => {
  const table = (remote: string, state: string) => `  sl  local_address rem_address   st tx_queue\n   0: 0100007F:B1C2 0100007F:${remote} ${state} 00000000:00000000`;
  assert.equal(driven(table("2406", "01")), true);
  assert.equal(driven(table("2406", "06")), false);
  assert.equal(driven(table("0050", "01")), false);
  assert.equal(driven(""), false);
});

