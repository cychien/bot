// A bot's Chrome on its owner's computer, for the websites that turn away whoever comes from a data center. It is the
// Chrome that is installed here, so it is always a new one, with a profile of its own: it begins without the owner's
// sign-ins, and keeps those that they make in it for the bot.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { DevTools } from "./devtools.ts";

const run = promisify(execFile);
const NAME = "Google Chrome";
const PLACES = ["/Applications", join(homedir(), "Applications")];
const VERSION = "Contents/Frameworks/Google Chrome Framework.framework/Versions/Current";
const LAUNCH_SERVICES = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
/** macOS checks all of a new copy the first time that it runs. */
const STARTS_WITHIN_MS = 40_000;
const ENDS_WITHIN_MS = 5_000;
const LOOK_MS = 50;

const programOf = (app: string) => join(app, "Contents/MacOS", NAME);

function versionOf(app: string): string | null {
  try {
    return readlinkSync(join(app, VERSION));
  } catch {
    return null;
  }
}

/** What the bots' Chromes run from: a copy of the one that is installed, which takes no room on the disk of its own. macOS
 * hands each link that the owner opens to the Chrome that first ran from its place, so the bots' need another place. */
export class Copy {
  readonly path: string;
  private readonly folder: string;
  private readonly places: readonly string[];
  private making: Promise<void> | null = null;

  constructor(folder: string, places: readonly string[] = PLACES) {
    this.folder = folder;
    this.places = places;
    this.path = join(folder, `${NAME}.app`);
  }

  /** The owner's own. */
  get installed(): string | null {
    return this.places.map((place) => join(place, `${NAME}.app`)).find((app) => versionOf(app)) ?? null;
  }

  /** Has it be as new as the owner's. None may run from it. */
  make(): Promise<void> {
    return (this.making ??= this.renew().finally(() => (this.making = null)));
  }

  private async renew(): Promise<void> {
    const { installed } = this;
    if (!installed) throw new Error("Google Chrome is not on this computer");
    if (versionOf(installed) === versionOf(this.path)) return;
    const fresh = join(this.folder, "new");
    rmSync(fresh, { recursive: true, force: true });
    mkdirSync(fresh, { recursive: true });
    await run("/bin/cp", ["-Rc", installed, fresh]);
    rmSync(this.path, { recursive: true, force: true });
    renameSync(join(fresh, `${NAME}.app`), this.path);
    rmSync(fresh, { recursive: true });
    await run(programOf(this.path), ["--version"], { timeout: STARTS_WITHIN_MS });
  }
}

/** What no website may even ask for. This computer is the owner's, and nobody may be there to say no. */
const NEVER = [
  "media_stream_camera", "media_stream_mic", "geolocation", "notifications", "clipboard", "file_system_write_guard", "usb_guard", "serial_guard", "hid_guard", "bluetooth_guard", "bluetooth_scanning",
  "midi_sysex", "local_fonts", "idle_detection", "window_placement", "local_network", "loopback_network", "keyboard_lock", "captured_surface_control",
];
const BLOCK = 2;
const NO_DOWNLOADS = 3;
/** Bucky's yellow, as Chrome writes a colour, so that the owner tells these windows from their own. */
const HAT = 0xfff4c539 | 0;
/** Not even the owner opens these here: what a bot has a page do on every load, it would do in their files as well. */
const NOT_WEB = ["file://*", "chrome://*", "view-source:*"];

const preferences = (name: string) => ({
  profile: { name, default_content_setting_values: Object.fromEntries(NEVER.map((what) => [what, BLOCK])) },
  browser: { theme: { user_color2: HAT, color_variant2: 1 } },
  // An owner who signs in to a website for their bot must not hand it all that their Google account keeps for Chrome.
  signin: { allowed: false, allowed_on_next_startup: false },
  credentials_enable_service: false,
  translate: { enabled: false },
  download_restrictions: NO_DOWNLOADS,
  fullscreen: { allowed: false },
  policy: { url_blocklist: NOT_WEB, url_allowlist: ["chrome://newtab", "chrome://new-tab-page"] },
});

export interface Start {
  /** The app to run. */
  app: string;
  /** Where the bot's profile is kept. */
  profile: string;
  /** What the owner calls the bot. */
  name: string;
  /** The address of the page that the bot was at. */
  page: string | null;
  /** The port here of its only way to the internet (chromes.ts). */
  proxy: number;
  /** Hears of its process before it can show anything. */
  began(pid: number): void;
}

export class Chrome {
  readonly devtools: DevTools;
  readonly ended: Promise<void>;
  private readonly process: ChildProcess;

  private constructor(process: ChildProcess, ended: Promise<void>, devtools: DevTools) {
    this.process = process;
    this.ended = ended;
    this.devtools = devtools;
  }

  static async start({ app, profile, name, page, proxy, began }: Start): Promise<Chrome> {
    await endLeft(profile);
    const file = join(profile, "Default", "Preferences");
    if (!existsSync(file)) {
      mkdirSync(join(profile, "Default"), { recursive: true });
      writeFileSync(file, JSON.stringify(preferences(name)));
    }
    const before = existsSync(join(profile, "Default", "Sessions"));
    const port = await freePort();
    const child = spawn(programOf(app), [
      `--user-data-dir=${profile}`,
      // Given port 0 Chrome picks one by itself, and tells every website that a program drives it.
      `--remote-debugging-port=${port}`,
      `--proxy-server=socks5://127.0.0.1:${proxy}`,
      "--proxy-bypass-list=<-loopback>",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      // Else Google's updater takes this copy for the owner's Chrome, and updates the owner's no more.
      "--disable-updater-scheduler",
      // Else it links its program elsewhere, and macOS warns the owner that this app wanted to modify another.
      "--disable-features=MacAppCodeSignClone",
      "--disable-extensions",
      // Also keeps the sign-ins that would end with Chrome.
      "--restore-last-session",
      ...(before ? [] : ["--no-startup-window"]),
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-crash-restore-bubble",
    ], { stdio: "ignore" });
    let gone = false;
    const ended = new Promise<void>((ready) => {
      const end = () => {
        gone = true;
        ready();
      };
      child.once("exit", end);
      child.once("error", end);
    });
    if (child.pid) began(child.pid);
    for (const until = Date.now() + STARTS_WITHIN_MS; !gone && Date.now() < until; await delay(LOOK_MS)) {
      const devtools = await DevTools.of(port, page);
      if (!devtools) continue;
      // Else macOS offers it beside the owner's wherever it lists what opens a link.
      void run(LAUNCH_SERVICES, ["-u", app]).catch(() => {});
      return new Chrome(child, ended, devtools);
    }
    child.kill();
    throw new Error("Chrome did not start");
  }

  async end(): Promise<void> {
    this.devtools.close();
    this.process.kill();
    await Promise.race([this.ended, delay(ENDS_WITHIN_MS, undefined, { ref: false }).then(() => this.process.kill("SIGKILL"))]);
  }
}

/** Ends what an earlier run of the app left in the profile. A second Chrome would only knock at that one, and leave. */
export async function endLeft(profile: string): Promise<void> {
  const running = () => {
    try {
      return Number(readlinkSync(join(profile, "SingletonLock")).split("-").at(-1));
    } catch {
      return null;
    }
  };
  const pid = running();
  if (!pid) return;
  const { stdout } = await run("/bin/ps", ["-o", "command=", "-p", String(pid)]).catch(() => ({ stdout: "" }));
  if (!stdout.includes(`--user-data-dir=${profile} `)) return;
  process.kill(pid);
  for (const until = Date.now() + ENDS_WITHIN_MS; running() === pid && Date.now() < until; ) await delay(LOOK_MS);
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as AddressInfo;
  await new Promise((ready) => server.close(ready));
  return port;
}
