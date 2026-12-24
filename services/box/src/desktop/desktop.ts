// This computer's screen: an X display with a window manager, a task bar, Chrome, and the few programs of a usual
// desktop. The bot's programs draw on it, and the owner watches and uses it from the chat (screens.ts). It starts when
// either first needs it and outlives the box. What it holds in memory slows every wake, so a rest ends it once nobody has
// used it for a while. Chrome opens its pages again the next time.
//
// Only the machine's own user may use it. Other users here run code nobody vouched for, such as previews, and this
// browser holds the owner's sign-ins: the display asks who connects, and the kernel guards Chrome's debugging port.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { type Locale, SCREEN_SIZE, type ScreenSize } from "../../../chat/src/wire.ts";
import { type Opened, type Tab, opened, tabs, tidy } from "./chrome.ts";
import { BACKGROUND, BROWSER, FILL, LOADS, ON_BAR, RESTORE, bus, buttons, entries, narrow, openers, programList, programs, taskBar, theme, windowManager } from "./look.ts";
import { Messages } from "./rfb.ts";
import type { Encoded, Encoder } from "./video.ts";
import { videoSource } from "./videoSource.ts";

export const DISPLAY = ":10";
export const CDP_PORT = 9222;
/** Chrome's way to the sites that it reaches through the owner's computer. */
export const PROXY_PORT = 9240;
/** The debugging port of the Chrome that this bot has on the owner's computer (companion/ownerchrome.ts). */
export const OWNERS_CDP_PORT = 9241;
/** How long it stays after its last use, over as many sleeps as that takes. */
export const KEEP_MS = 30 * 60_000;
/** How long it waits for the owner once the bot asked them to do something on it. */
export const ASKED_MS = 24 * 60 * 60_000;
const UPGRADE_EVERY_MS = 7 * 24 * 60 * 60_000;
const INSTALL_MS = 10 * 60_000;
const INSTALL_AGAIN_MS = 60 * 60_000;
const START_MS = 15_000;
const STOP_MS = 5_000;
const LOOK_MS = 50;
/** How long a small program may take to load from the disk of a machine that just woke. */
const LOAD_MS = 10_000;
/** How long a program may take to fetch what is pasted into it, and to fetch it again: Chrome does so twice. */
const PASTE_MS = 1_500;
const PASTE_AGAIN_MS = 120;

const INSTALLER = fileURLToPath(new URL("./install.sh", import.meta.url));
/** What the installer puts here changes with these, and it leaves their sum behind. */
export const VERSION = createHash("sha256").update(readFileSync(INSTALLER)).update(videoSource).digest("hex");
/** The last thing the installer writes, each time it runs, and what one from before versions wrote last. */
const INSTALLED = "/var/lib/bucky/screen";
const INSTALLED_BEFORE_VERSIONS = "/etc/opt/chrome/policies/managed/bucky.json";
const OUTPUT = "VNC-0";
/** What the installer makes of video.c. */
const ENCODER = "/usr/local/lib/bucky/screen-video";

export interface System {
  /** Where an X display leaves its lock and its socket. */
  tmp: string;
  /** When the installer last ran to its end, and which version of it, or null. Before versions it brought no more than a
   * browser, and says "". */
  installed(): { at: number; version: string } | null;
  /** Runs a program to its end, and rejects unless that is a good one. */
  run(program: string, args: string[], options?: { env?: Record<string, string>; input?: string; timeout?: number }): Promise<void>;
  /** Starts a program that outlives the box. */
  launch(program: string, args: string[], options: { env: Record<string, string>; log: string }): void;
  /** Has `text` on the clipboard while `paste` runs and until a program took it, and then nothing. */
  lend(text: string, env: Record<string, string>, paste: () => Promise<void>): Promise<void>;
  /** Whether something takes connections at a Unix socket or a local port. */
  answers(at: string | number): Promise<boolean>;
  /** Chrome's open pages. */
  tabs(): Promise<Tab[]>;
  /** What the page opened since `before` shows. */
  opened(before: Tab[]): Promise<Opened>;
  /** Closes the pages not used for the longest. */
  tidy(): Promise<void>;
  /** Starts to encode the screen, or null where the encoder is not installed. */
  encode(env: Record<string, string>, on: Encoded): Encoder | null;
  end(pid: number): Promise<void>;
}

export class Desktop {
  private readonly folder: string;
  private readonly profile: string;
  private readonly home: string;
  readonly system: System;
  private readonly now: () => number;
  private starting: Promise<void> | null = null;
  private installing: Promise<void> | null = null;
  private installAfter = 0;
  private welcoming: Promise<void> | null = null;
  private sizing: Promise<void> = Promise.resolve();
  private keptUntil: number;
  /** Unknown for a display that an earlier box started. */
  private size: ScreenSize | null = null;
  /** Nothing was opened on it since it started. */
  private bare = false;
  /** The owner's, for what pages and programs show. */
  locale: Locale = {};

  constructor(home: string, system: System = LINUX, now: () => number = Date.now) {
    this.home = home;
    this.folder = join(home, ".agents", "box", "desktop");
    this.profile = join(home, ".config", "bucky-browser");
    this.system = system;
    this.now = now;
    this.keptUntil = now() + KEEP_MS;
  }

  /** Where it serves VNC. */
  get socket(): string {
    return join(this.folder, "vnc.sock");
  }

  installed(): boolean {
    return this.system.installed() !== null;
  }

  private upToDate(): boolean {
    return this.system.installed()?.version === VERSION;
  }

  private at(name: string): string {
    return join(this.folder, name);
  }

  private entry(id: string): string {
    return this.at(`share/applications/${id}.desktop`);
  }

  start(): Promise<void> {
    this.used();
    return (this.starting ??= this.begin().finally(() => {
      this.starting = null;
    }));
  }

  private async begin(): Promise<void> {
    if (await this.stands()) return;
    if (!this.installed()) await this.install();
    const whole = this.system.installed()!.version !== "";
    rmSync(this.at("share"), { recursive: true, force: true });
    for (const folder of ["", "theme/openbox-3", "xdg", "share/applications"]) mkdirSync(this.at(folder), { recursive: true, mode: 0o700 });
    if (whole) writeFileSync(this.at("whole"), "");
    else rmSync(this.at("whole"), { force: true });
    writeFileSync(this.at("bus.xml"), bus(this.at("bus")));
    const browser = ["google-chrome-stable", ...this.browserArgs()].join(" ");
    for (const [id, entry] of Object.entries(entries(browser, this.at("programs.rasi")))) writeFileSync(this.entry(id), entry);
    writeFileSync(this.at("xdg/mimeapps.list"), openers());
    this.dress(SCREEN_SIZE);
    reopenPages(this.profile);

    const authority = this.at("authority");
    const sockets = join(this.system.tmp, ".X11-unix");
    for (const left of [authority, this.socket, this.at("bus"), this.displayLock, join(sockets, `X${DISPLAY.slice(1)}`)]) rmSync(left, { force: true });
    const { uid, username } = userInfo();
    await Promise.all([
      this.system.run("xauth", ["-q", "-f", authority, "add", DISPLAY, ".", randomBytes(16).toString("hex")]),
      this.system.run("sudo", ["-n", "install", "-d", "-m", "1777", sockets]),
      this.system.run("sudo", ["-n", "nft", "-f", "-"], { input: guard(uid) }),
    ]);
    this.size = SCREEN_SIZE;
    this.launch("Xvnc", [DISPLAY, "-geometry", `${SCREEN_SIZE.width}x${SCREEN_SIZE.height}`, "-depth", "24", "-auth", authority,
      "-rfbport", "-1", "-rfbunixpath", this.socket, "-rfbunixmode", "0600", "-SecurityTypes", "None", "-UseBlacklist=0", "-AlwaysShared", "-AcceptCutText=0", "-SendCutText=0", "-nolisten", "tcp", "-nolisten", "local"]);
    await this.until(() => this.system.answers(this.socket), "The display did not start.");
    await this.system.run("xhost", [`+si:localuser:${username}`], { env: { ...this.env(), XAUTHORITY: authority } });
    await this.system.run("xsetroot", ["-solid", BACKGROUND], { env: this.env() });
    const manager = ["openbox", "--config-file", this.at("openbox.xml")];
    if (whole) {
      this.launch("xsettingsd", ["-c", this.at("xsettings")]);
      this.launch("dbus-run-session", ["--config-file", this.at("bus.xml"), "--", ...manager]);
    } else {
      this.launch(manager[0]!, manager.slice(1));
    }
    this.launch("tint2", ["-c", this.at("tint2rc")]);
    // Chrome looks for it once, as it starts, and shows a second title bar where it finds none.
    await this.until(() => this.system.run("xdotool", ["get_num_desktops"], { env: this.env() }).then(() => true, () => false), "The window manager did not start.")
      .catch((error) => console.error("box: desktop:", error));
    this.bare = true;
    if (!this.upToDate() || this.now() - this.system.installed()!.at > UPGRADE_EVERY_MS) {
      void this.install().catch((error) => console.error("box: desktop upgrade:", error));
    }
  }

  /** The settings that go with a size. */
  private dress(size: ScreenSize): void {
    writeFileSync(this.at("theme/openbox-3/themerc"), theme(size.scale));
    for (const { name, picture } of buttons(size.scale)) writeFileSync(this.at(`theme/openbox-3/${name}`), picture);
    writeFileSync(this.at("openbox.xml"), windowManager(this.at("theme"), size));
    writeFileSync(this.at("xsettings"), programs(size.scale));
    writeFileSync(this.at("programs.rasi"), programList(size));
    writeFileSync(this.at("tint2rc"), taskBar([BROWSER, ...(this.whole() ? ON_BAR : [])].map((id) => this.entry(id)), size));
  }

  /** Whether the display was started with more than a browser, all of which can change its scale while it runs. */
  private whole(): boolean {
    return existsSync(this.at("whole"));
  }

  /** Installs what is missing before anyone waits for it, behind the work that keeps the machine awake. */
  prepare(): void {
    if (this.installing || this.now() < this.installAfter || this.upToDate()) return;
    void this.install("nice", ["-n", "19", "sh"]).catch((error) => {
      this.installAfter = this.now() + INSTALL_AGAIN_MS;
      console.error("box: desktop install:", error);
    });
  }

  /** Whether the display is there and lets this user in. One that is there but does not was left half started, and ends. */
  private async stands(): Promise<boolean> {
    if (!(await this.system.answers(this.socket))) return false;
    if (await this.system.run("xset", ["q"], { env: this.env() }).then(() => true, () => false)) return true;
    await this.endDisplay();
    return false;
  }

  private async endDisplay(): Promise<void> {
    const display = displayPid(this.displayLock);
    if (display !== null) await this.system.end(display);
  }

  private install(program = "sh", args: string[] = []): Promise<void> {
    if (this.installing) return this.installing;
    const video = this.at("video.c");
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    writeFileSync(video, videoSource);
    return (this.installing = this.system.run(program, [...args, INSTALLER, video], { timeout: INSTALL_MS }).finally(() => {
      this.installing = null;
    }));
  }

  /** `url` in a tab of its own, and what that shows. */
  async browse(url: string): Promise<Opened> {
    const before = await this.system.tabs();
    await this.openChrome(url);
    const tab = await this.system.opened(before);
    await this.system.tidy();
    return tab;
  }

  private async openChrome(...urls: string[]): Promise<void> {
    await this.start();
    this.bare = false;
    this.launch("google-chrome-stable", [...this.browserArgs(), ...urls]);
    await this.until(() => this.system.answers(CDP_PORT), "Chrome did not start.");
  }

  /** What the owner finds on a desktop that the bot put nothing on. */
  welcome(): Promise<void> {
    return (this.welcoming ??= this.start().then(() => (this.bare ? this.openChrome() : undefined)).finally(() => {
      this.welcoming = null;
    }));
  }

  /** Has the programs' files read before the owner opens one. The machine forgets them as it sleeps, and one opened from
   * its slow disk can take 5 seconds and more. */
  readAhead(): void {
    if (!this.whole()) return;
    for (const load of LOADS) void this.system.run("nice", ["-n", "19", ...load], { env: this.env() }).catch(() => {});
  }

  /** The bot is about to open programs of its own. */
  taken(): void {
    this.bare = false;
  }

  resize(size: ScreenSize): Promise<void> {
    return (this.sizing = this.sizing.catch(() => {}).then(() => this.fit(size)));
  }

  private async fit(asked: ScreenSize): Promise<void> {
    const size: ScreenSize = this.whole() ? asked : { ...asked, scale: 1 };
    const before = this.size;
    if (before && nameOf(before) === nameOf(size) && before.scale === size.scale) return;
    await this.setMode(size, before);
    if (this.whole()) await this.redress(size, before);
    this.size = size;
  }

  private async setMode(size: ScreenSize, before: ScreenSize | null): Promise<void> {
    const xrandr = (...args: string[]) => this.system.run("xrandr", args, { env: this.env() });
    const [mode, old] = [nameOf(size), before && nameOf(before)];
    if (mode === old) return;
    const [width, height] = [size.width * size.scale, size.height * size.scale];
    const known = () => {};
    await xrandr("--newmode", mode, "0", ...[width, 0, 0, width, height, 0, 0, height].map(String)).catch(known);
    await xrandr("--addmode", OUTPUT, mode).catch(known);
    await xrandr("--output", OUTPUT, "--mode", mode);
    if (!old || old === nameOf(SCREEN_SIZE)) return;
    await xrandr("--delmode", OUTPUT, old).catch(known);
    await xrandr("--rmmode", old).catch(known);
  }

  /** Has what runs take the settings of another size. */
  private async redress(size: ScreenSize, before: ScreenSize | null): Promise<void> {
    this.dress(size);
    const windows = narrow(size) ? FILL : before && narrow(before) ? RESTORE : null;
    if (windows) await this.system.run("xdotool", ["key", windows], { env: this.env() });
    const signal = (name: string, program: string) => this.system.run("pkill", [`-${name}`, "-x", "-u", String(userInfo().uid), program]);
    await Promise.all([signal("HUP", "xsettingsd"), signal("USR1", "tint2"), this.system.run("openbox", ["--reconfigure"], { env: this.env() })]);
  }

  /** The screen as H.264, where this machine can make it: the encoder of another version may not understand this one. */
  encode(on: Encoded): Encoder | null {
    return this.upToDate() ? this.system.encode(this.env(), on) : null;
  }

  /** Types what no key stands for, and long pastes. */
  type(text: string): Promise<void> {
    return this.system.lend(text, this.env(), () => this.system.run("xdotool", ["key", "shift+Insert"], { env: this.env() }));
  }

  used(): void {
    this.keptUntil = Math.max(this.keptUntil, this.now() + KEEP_MS);
  }

  /** The bot asked the owner to do something here. */
  asked(): void {
    this.keptUntil = this.now() + ASKED_MS;
  }

  /** The owner was here, and left. */
  left(): void {
    this.keptUntil = this.now() + KEEP_MS;
  }

  /** The machine sleeps next. */
  async rest(): Promise<void> {
    if (this.now() < this.keptUntil || this.starting || !(await this.system.answers(this.socket))) return;
    const browser = browserPid(this.profile);
    if (browser !== null) await this.system.end(browser);
    await this.endDisplay();
  }

  private get displayLock(): string {
    return join(this.system.tmp, `.X${DISPLAY.slice(1)}-lock`);
  }

  private browserArgs(): string[] {
    const { language } = this.locale;
    return [`--user-data-dir=${this.profile}`, `--remote-debugging-port=${CDP_PORT}`, "--no-first-run", "--no-default-browser-check", "--password-store=basic", "--hide-crash-restore-bubble",
      // WebGL without a graphics card, which maps and 3D pages need.
      "--enable-unsafe-swiftshader",
      // Its profile keeps telling websites the language it began with.
      ...(language ? [`--accept-lang=${acceptLanguages(language)}`] : [])];
  }

  /** Where a program finds the display, the other programs on it, and which of them opens what. */
  surroundings(): Record<string, string> {
    return {
      DISPLAY,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${this.at("bus")}`,
      XDG_DATA_DIRS: `${this.at("share")}:/usr/local/share:/usr/share`,
      XDG_CONFIG_DIRS: `${this.at("xdg")}:/etc/xdg`,
    };
  }

  /** Nothing of the box's own environment, which holds its secrets. */
  private env(): Record<string, string> {
    const { timezone, language } = this.locale;
    return {
      HOME: this.home,
      PATH: "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      ...this.surroundings(),
      ...(timezone ? { TZ: timezone } : {}),
      ...(language ? { LANGUAGE: localeName(language) } : {}),
    };
  }

  private launch(program: string, args: string[]): void {
    this.system.launch(program, args, { env: this.env(), log: join(this.folder, `${program}.log`) });
  }

  private async until(ready: () => Promise<boolean>, otherwise: string): Promise<void> {
    const by = this.now() + START_MS;
    while (!(await ready())) {
      if (this.now() >= by) throw new Error(otherwise);
      await delay(LOOK_MS);
    }
  }
}

/** A mode is named by its pixels. */
const nameOf = ({ width, height, scale }: ScreenSize) => `${width * scale}x${height * scale}`;

/** `zh-TW` as programs here say it: `zh_TW`. */
function localeName(tag: string): string {
  const { language, region } = new Intl.Locale(tag).maximize();
  return region ? `${language}_${region}` : language;
}

/** The languages that a browser of the owner's own would ask websites for. */
function acceptLanguages(tag: string): string {
  const [language, region] = localeName(tag).split("_");
  return [...new Set([region ? `${language}-${region}` : language, language, "en-US", "en"])].join(",");
}

/** The kernel refuses these ports, which lead to where the owner is signed in, to every other user. Loaded again, it
 * replaces itself. */
export const guard = (uid: number) => `table inet bucky_desktop
delete table inet bucky_desktop
table inet bucky_desktop {
  chain output {
    type filter hook output priority filter; policy accept;
    oif "lo" tcp dport { ${CDP_PORT}, ${PROXY_PORT}, ${OWNERS_CDP_PORT} } meta skuid != ${uid} reject with tcp reset
  }
}
`;

/** Whether a program is connected to Chrome's debugging port, from Linux's table of connections, beside `own` of the box. */
export function driven(connections: string, own = 0): boolean {
  const port = `:${CDP_PORT.toString(16).toUpperCase().padStart(4, "0")}`;
  const connected = connections.split("\n").filter((line) => {
    const [, , remote, state] = line.trim().split(/\s+/);
    return state === "01" && remote?.endsWith(port);
  });
  return connected.length > own;
}

export function drivenNow(own: number): boolean {
  try {
    return driven(readFileSync("/proc/net/tcp", "utf8"), own);
  } catch {
    return false;
  }
}

/** Has Chrome open its last pages again when it starts, unless the owner chose otherwise in its settings. */
function reopenPages(profile: string): void {
  const file = join(profile, "Default", "Preferences");
  let preferences: { session?: { restore_on_startup?: number } } = {};
  if (existsSync(file)) {
    try {
      preferences = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return;
    }
  }
  if (preferences.session?.restore_on_startup !== undefined) return;
  mkdirSync(join(profile, "Default"), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ ...preferences, session: { ...preferences.session, restore_on_startup: 1 } }), { mode: 0o600 });
}

/** Chrome's lock on its profile links to `<machine>-<pid>`. */
function browserPid(profile: string): number | null {
  try {
    return pidOf(/-(\d+)$/.exec(readlinkSync(join(profile, "SingletonLock")))?.[1]);
  } catch {
    return null;
  }
}

function displayPid(lock: string): number | null {
  try {
    return pidOf(readFileSync(lock, "utf8").trim());
  } catch {
    return null;
  }
}

function pidOf(text: string | undefined): number | null {
  const pid = Number(text);
  return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}

const LINUX: System = {
  tmp: "/tmp",
  installed() {
    const at = statSync(INSTALLED, { throwIfNoEntry: false })?.mtimeMs;
    if (at !== undefined) return { at, version: readFileSync(INSTALLED, "utf8").trim() };
    const before = statSync(INSTALLED_BEFORE_VERSIONS, { throwIfNoEntry: false })?.mtimeMs;
    return before === undefined ? null : { at: before, version: "" };
  },
  run: (program, args, { env, input, timeout = START_MS } = {}) =>
    new Promise((done, fail) => {
      const child = execFile(program, args, { timeout, maxBuffer: 16 << 20, ...(env ? { env } : {}) }, (error, _out, err) =>
        error ? fail(new Error(`${program}: ${err.trim().split("\n").at(-1) || error.message}`)) : done());
      child.stdin?.on("error", () => {});
      child.stdin?.end(input ?? "");
    }),
  lend: (text, env, paste) =>
    new Promise((done, fail) => {
      const clipboard = spawn("xclip", ["-quiet", "-selection", "clipboard"], { env, stdio: ["pipe", "ignore", "pipe"] });
      let ending: NodeJS.Timeout | undefined;
      const endIn = (ms: number) => {
        clearTimeout(ending);
        ending = setTimeout(() => clipboard.kill(), ms);
      };
      endIn(LOAD_MS);
      clipboard.once("error", fail);
      clipboard.once("close", () => {
        clearTimeout(ending);
        done();
      });
      // It speaks once it has the clipboard, and then for each time it was read.
      clipboard.stderr.once("data", () => {
        let read = false;
        clipboard.stderr.on("data", () => {
          read = true;
          endIn(PASTE_AGAIN_MS);
        });
        endIn(LOAD_MS);
        paste().then(() => read || endIn(PASTE_MS), fail);
      });
      clipboard.stdin.on("error", () => {});
      clipboard.stdin.end(text);
    }),
  launch(program, args, { env, log }) {
    const out = openSync(log, "w", 0o600);
    const child = spawn(program, args, { cwd: env.HOME, env, detached: true, stdio: ["ignore", out, out] });
    closeSync(out);
    child.on("error", (error) => console.error(`box: ${program}:`, error));
    child.unref();
  },
  answers: (at) =>
    new Promise((tell) => {
      const socket = typeof at === "string" ? connect(at) : connect(at, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        tell(true);
      });
      socket.once("error", () => tell(false));
    }),
  tabs: () => tabs(CDP_PORT),
  opened: (before) => opened(CDP_PORT, before),
  tidy: () => tidy(CDP_PORT),
  encode(env, { picture, ended }) {
    if (!existsSync(ENCODER)) return null;
    // Its threads sleep between pictures instead of spinning.
    const child = spawn(ENCODER, { env: { ...env, GOMP_SPINCOUNT: "0" }, stdio: ["pipe", "pipe", "pipe"] });
    const pictures = new Messages((bytes) => (bytes.length < 4 ? null : 4 + bytes.readUInt32BE(0)));
    const tell = (number: number) => {
      const word = Buffer.alloc(4);
      word.writeUInt32LE(number);
      child.stdin.write(word);
    };
    child.stdout.on("data", (bytes: Buffer) => {
      for (const message of pictures.from(bytes)) picture(message.subarray(4));
    });
    child.stderr.on("data", (text) => console.error("box: screen video:", String(text).trim()));
    child.stdin.on("error", () => {});
    child.once("error", (error) => console.error("box: screen video:", error));
    child.once("close", ended);
    return { next: () => tell(0), held: () => tell(1), limit: tell, end: () => child.kill() };
  },
  async end(pid) {
    const signal = (name: NodeJS.Signals | 0) => {
      try {
        return process.kill(pid, name);
      } catch {
        return false;
      }
    };
    const by = Date.now() + STOP_MS;
    signal("SIGTERM");
    while (signal(0) && Date.now() < by) await delay(LOOK_MS);
    signal("SIGKILL");
  },
};
