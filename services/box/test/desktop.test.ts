import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ASKED_MS, CDP_PORT, Desktop, KEEP_MS, OWNERS_CDP_PORT, PROXY_PORT, driven, guard } from "../src/desktop/desktop.ts";
import { FILL, RESTORE } from "../src/desktop/look.ts";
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
    assert.deepEqual([older.launched(), older.did.at(-1)![0]], [["Xvnc", "openbox", "tint2"], "sh"]);
  });

  test("opens no program before the window manager is there", async () => {
    let looks = 0;
    system.fails = (args) => args[0] === "get_num_desktops" && ++looks < 3;
    await desktop.welcome();
    const ran = system.did.map(([program]) => program);
    assert.equal(looks, 3);
    assert.ok(ran.lastIndexOf("xdotool") < ran.indexOf("google-chrome-stable"));
  });

  test("gives programs none of the box's environment, and the owner's timezone and language", async () => {
    process.env.BOX_TEST_SECRET = "secret";
    desktop.locale = { timezone: "Asia/Taipei", language: "zh-TW" };
    await desktop.browse("https://example.com/");
    delete process.env.BOX_TEST_SECRET;
    const chrome = system.did.find(([p]) => p === "google-chrome-stable")!;
    assert.equal(chrome.at(-1), "https://example.com/");
    assert.deepEqual(Object.keys(system.environment).sort(), ["DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "HOME", "LANG", "LANGUAGE", "PATH", "TZ", "XDG_CONFIG_DIRS", "XDG_DATA_DIRS"]);
    assert.deepEqual([system.environment.TZ, system.environment.LANGUAGE], ["Asia/Taipei", "zh_TW"]);
  });

  test("names the owner's language as programs here do, and as websites expect it", async () => {
    for (const [language, name, accepts] of [
      ["zh-Hant", "zh_TW", "zh-TW,zh,en-US,en"], ["en", "en_US", "en-US,en"], ["en-GB", "en_GB", "en-GB,en,en-US"], ["ja-JP", "ja_JP", "ja-JP,ja,en-US,en"], ["zh-Hans-CN", "zh_CN", "zh-CN,zh,en-US,en"],
    ] as const) {
      desktop.locale = { language };
      await desktop.browse("https://example.com/");
      assert.equal(system.environment.LANGUAGE, name);
      assert.ok(system.did.findLast(([program]) => program === "google-chrome-stable")!.includes(`--accept-lang=${accepts}`));
    }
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
    system.page = { url: "https://example.com/", title: "Example", status: 403, text: "Blocked", loaded: true, error: null, checking: false, since: 1 };
    assert.deepEqual(await desktop.browse("https://example.com/"), { id: "tab", page: system.page });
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
    await assert.rejects(desktop.resize({ width: 500, height: 900, scale: 1 }));
    system.fails = () => false;
    await desktop.resize({ width: 500, height: 900, scale: 1 });
    await desktop.resize({ width: 500, height: 900, scale: 1 });
    await desktop.resize({ width: 1280, height: 800, scale: 1 });
    const modes = system.did.filter(([p, ...args]) => p === "xrandr" && (args.includes("--mode") || args.includes("--rmmode"))).map((d) => d.slice(-1)[0]);
    assert.deepEqual(modes, ["500x900", "500x900", "1280x800", "500x900"]);
  });

  const settings = (name: string) => readFileSync(join(home, ".agents", "box", "desktop", name), "utf8");
  const modes = () => system.did.filter(([p, ...args]) => p === "xrandr" && args.includes("--mode")).map((d) => d.at(-1));

  test("gives a dense device twice the pixels, and has what runs draw at twice the size", async () => {
    await desktop.start();
    assert.match(settings("xsettings"), /^Gdk\/WindowScalingFactor 1$/m);
    await desktop.resize({ width: 1000, height: 700, scale: 2 });
    assert.deepEqual(modes(), ["2000x1400"]);
    assert.match(settings("xsettings"), /^Gdk\/WindowScalingFactor 2$/m);
    assert.match(settings("tint2rc"), /^panel_size = 100% 80$/m);
    assert.deepEqual(system.did.filter(([p]) => p === "pkill").map((d) => d.at(-1)).sort(), ["tint2", "xsettingsd"]);
    await desktop.resize({ width: 2000, height: 1400, scale: 1 });
    assert.deepEqual(modes(), ["2000x1400"]);
    assert.match(settings("xsettings"), /^Gdk\/WindowScalingFactor 1$/m);
  });

  test("fills a phone with every window, and gives them their sizes back on a computer", async () => {
    const pressed = () => system.did.filter(([, what]) => what === "key").map((d) => d.at(-1));
    await desktop.start();
    assert.match(settings("openbox.xml"), /<application class="Google-chrome" type="normal"><maximized>yes/);
    await desktop.resize({ width: 1440, height: 900, scale: 2 });
    assert.deepEqual(pressed(), []);
    await desktop.resize({ width: 500, height: 900, scale: 2 });
    assert.match(settings("openbox.xml"), /<application type="normal"><maximized>yes/);
    await desktop.resize({ width: 1440, height: 900, scale: 2 });
    assert.deepEqual(pressed(), [FILL, RESTORE]);
  });

  test("draws the windows' buttons as the window manager reads them, with their bits on lines of their own", async () => {
    await desktop.start();
    assert.equal(settings("theme/openbox-3/iconify.xbm"),
      `#define iconify_width 10\n#define iconify_height 10\nstatic unsigned char iconify_bits[] = {\n${[...Array(8).fill("0x00, 0x00"), "0xff, 0x03", "0x00, 0x00"].join(", ")} };\n`);
    await desktop.resize({ width: 1000, height: 700, scale: 2 });
    assert.match(settings("theme/openbox-3/iconify.xbm"), /^#define iconify_width 20$/m);
  });

  test("opens links and files with the bot's own browser and programs, in place of what the machine brought", async () => {
    await desktop.start();
    const chrome = settings("share/applications/google-chrome.desktop");
    assert.match(chrome, new RegExp(`^Exec=google-chrome-stable --user-data-dir=${join(home, ".config", "bucky-browser")} .*%U$`, "m"));
    assert.match(settings("xdg/mimeapps.list"), /^x-scheme-handler\/https=google-chrome.desktop$/m);
    assert.match(settings("xdg/mimeapps.list"), /^inode\/directory=thunar.desktop$/m);
    const { XDG_DATA_DIRS, XDG_CONFIG_DIRS } = desktop.surroundings();
    assert.deepEqual([XDG_DATA_DIRS!.split(":")[0], XDG_CONFIG_DIRS!.split(":")[0]], ["share", "xdg"].map((name) => join(home, ".agents", "box", "desktop", name)));
  });

  test("starts what an older installer left, as it was then, and brings it up to date behind it", async () => {
    system.version = "";
    await desktop.start();
    assert.deepEqual(system.launched(), ["Xvnc", "openbox", "tint2"]);
    assert.ok(!system.did.some(([p]) => p === "xsettingsd" || p === "dbus-run-session"));
    assert.equal(system.did.filter(([p]) => p === "sh").length, 1);
    assert.equal(settings("tint2rc").match(/launcher_item_app/g)!.length, 1);
    await desktop.resize({ width: 500, height: 900, scale: 2 });
    assert.deepEqual(modes(), ["500x900"]);
  });

  test("starts all of what another version left, and brings that up to date too", async () => {
    system.version = "another";
    await desktop.start();
    assert.ok(system.did.some(([p]) => p === "xsettingsd"));
    assert.equal(system.did.filter(([p]) => p === "sh").length, 1);
    await desktop.resize({ width: 500, height: 900, scale: 2 });
    assert.deepEqual(modes(), ["1000x1800"]);
  });

  test("loads the programs ahead of a click, where there are any", async () => {
    const loaded = () => system.did.filter(([, option]) => option?.endsWith("-version")).map(([program]) => program);
    system.version = "";
    await desktop.start();
    desktop.readAhead();
    assert.deepEqual(loaded(), []);
    system = new FakeSystem(join(home, "tmp2"));
    desktop = new Desktop(join(home, "home2"), system, () => now);
    await desktop.start();
    desktop.readAhead();
    assert.deepEqual(loaded(), ["xclip", "thunar", "mousepad", "xfce4-terminal", "rofi", "ristretto"]);
  });

  test("shows no video from another version's encoder", () => {
    system.encoder = { next: () => {}, limit: () => {}, held: () => {}, end: () => {} };
    assert.ok(desktop.encode({ picture: () => {}, ended: () => {} }));
    system.version = "another";
    assert.equal(desktop.encode({ picture: () => {}, ended: () => {} }), null);
  });

  test("brings an older install up to date ahead of its next use", async () => {
    system.version = "";
    desktop.prepare();
    await new Promise(setImmediate);
    desktop.prepare();
    assert.equal(system.did.filter(([p]) => p === "sh").length, 1);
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

test("the kernel keeps other users off Chrome's debugging port and its way to the owner's computer", () => {
  assert.match(guard(1000), new RegExp(`tcp dport \\{ ${CDP_PORT}, ${PROXY_PORT}, ${OWNERS_CDP_PORT} \\} meta skuid != 1000 reject`));
});

test("reads from the table of connections whether a program drives Chrome", () => {
  const table = (remote: string, state: string) => `  sl  local_address rem_address   st tx_queue\n   0: 0100007F:B1C2 0100007F:${remote} ${state} 00000000:00000000`;
  assert.equal(driven(table("2406", "01")), true);
  assert.equal(driven(table("2406", "06")), false);
  assert.equal(driven(table("0050", "01")), false);
  assert.equal(driven(""), false);
  assert.equal(driven(table("2406", "01"), 1), false);
  assert.equal(driven(`${table("2406", "01")}\n${table("2406", "01")}`, 1), true);
});

