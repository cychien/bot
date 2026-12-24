// The Bucky app for the Mac. It shows the web client, brings its notices, and lends the owner's bots what the owner lets
// them use of this computer. All else is the web client's, which stays the newest one without an update of this app.
import { execFile } from "node:child_process";
import { hostname } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type IpcMainInvokeEvent, Menu, Notification, app, ipcMain, powerMonitor, session, shell } from "electron";
import type { Caller, Notice } from "../../../services/chat/src/computerwire.ts";
import type { MacState } from "../../../services/chat/src/macapp.ts";
import { type Lent, lent } from "../../../services/chat/src/wire.ts";
import { sessionAccount } from "../../../services/gateway/src/identity.ts";
import { Chromes } from "./chromes.ts";
import { Connection } from "./connection.ts";
import { Front } from "./front.ts";
import { Lender } from "./lender.ts";
import { ComputerLink } from "./link.ts";
import { applicationMenu, menuBarItem } from "./menus.ts";
import { Settings } from "./settings.ts";
import { BrowserSignIn } from "./signin.ts";
import { MainWindow } from "./window.ts";

const ORIGIN = process.env.BUCKY_ORIGIN ?? "https://app.hirebucky.com";
const SESSION_COOKIE = "__Host-session";
/** What the page may do beyond showing itself. Notices come from the app instead. */
const ALLOWED = new Set(["clipboard-sanitized-write", "fullscreen"]);
const TELL_MS = 300;
/** macOS asks at an app's first notice whether it may show any. This one makes it ask at setup, not when a bot has something to say. */
const FIRST_NOTICE = { title: "Your bots will reach you here", body: "When one has finished, or needs you.", url: "/" };

/** A small program of the app's own, for what only macOS knows (native/). */
const native = (name: string) => join(app.isPackaged ? process.resourcesPath : join(__dirname, ".."), name);

function start(): void {
  const settings = new Settings(join(app.getPath("userData"), "settings.json"));
  const pages = session.defaultSession;
  const window = new MainWindow({ origin: ORIGIN, version: app.getVersion(), place: settings.value.window, placed: (place) => settings.set({ window: place }) });
  const signIn = new BrowserSignIn(ORIGIN, (url) => void shell.openExternal(url));
  const notices = new Set<Notification>();
  let name = hostname().replace(/\.local$/, "");
  let telling: NodeJS.Timeout | null = null;

  const state = (): MacState => {
    const { id, lends, asked } = settings.value;
    const { up, metered } = connection.state;
    const open = new Set(chromes.open.map(({ key }) => key));
    const chrome = { installed: chromes.installed, bots: chromes.all.map(({ key, id, name }) => ({ id, name, open: open.has(key) })) };
    return { id, name, lends, asked, resting: !up ? "offline" : metered ? "metered" : null, today: settings.usedToday(), opensAtLogin: app.getLoginItemSettings().openAtLogin, chrome };
  };
  const lending = () => (connection.state.up && !connection.state.metered ? settings.value.lends : []);
  const tell = () => {
    telling ??= setTimeout(() => {
      telling = null;
      window.tell("state", state());
    }, TELL_MS);
  };
  const lend = (what: Lent, on: boolean) => {
    settings.lend(what, on);
    link.say();
    if (what === "chrome") chromes.lent(on);
    window.tell("state", state());
  };
  const showChrome = (bot: Caller) => void chromes.show(bot).catch((error) => console.error("chrome:", error));
  const openAtLogin = (on: boolean) => {
    app.setLoginItemSettings({ openAtLogin: on });
    window.tell("state", state());
  };

  const notify = ({ title, body, url }: Pick<Notice, "title" | "body" | "url">) => {
    const notice = new Notification({ title, body });
    notices.add(notice);
    notice.on("click", () => window.show(url));
    notice.on("close", () => notices.delete(notice));
    notice.show();
  };
  /** The session to dial with. What one account's owner lent is not lent to another account's bots. */
  const sessionCookie = async () => {
    const [cookie] = await pages.cookies.get({ url: ORIGIN, name: SESSION_COOKIE });
    if (!cookie) return null;
    if (settings.belongTo(sessionAccount(cookie.value))) {
      chromes.forget();
      window.tell("state", state());
    }
    chromes.lent(settings.value.lends.includes("chrome"));
    return `${SESSION_COOKIE}=${cookie.value}`;
  };

  const lender = new Lender((host, bytes) => {
    settings.used(host, bytes);
    tell();
  });
  const front = new Front(native("front"));
  const chromes = new Chromes({
    folder: join(app.getPath("userData"), "chrome"),
    reach: (host, port) => (lending().includes("chrome") ? lender.reach(host, port) : Promise.reject(new Error("not lent"))),
    front,
    changed: tell,
  });
  const link = new ComputerLink({
    origin: ORIGIN,
    session: sessionCookie,
    says: () => ({ id: settings.value.id, name, lends: settings.value.lends, ready: connection.state.up && !connection.state.metered }),
    asked: (wants, bot, target, answer) => void (wants === "chrome" ? chromes.asked(bot, answer) : lender.asked(target, answer)),
    notice: notify,
    forgotten: () => {
      settings.set({ lends: [] });
      chromes.lent(false);
      link.say();
      window.tell("state", state());
    },
  });
  let network = "";
  const connection = new Connection(native("connection"), () => {
    const { up, by } = connection.state;
    if (lending().length === 0) chromes.pause();
    if (up && by !== network) {
      network = by;
      link.start();
      window.retry();
    } else link.say();
    window.tell("state", state());
  });

  const answer = (channel: string, act: (...given: never[]) => unknown) =>
    ipcMain.handle(channel, ({ senderFrame }: IpcMainInvokeEvent, ...given) => {
      if (!senderFrame || senderFrame.parent || !window.isOurs(senderFrame.url)) throw new Error("not allowed");
      return act(...(given as never[]));
    });
  answer("state", state);
  answer("lend", (what: unknown, on: unknown) => {
    if (!settings.value.asked) notify(FIRST_NOTICE);
    lent([what])?.forEach((one) => lend(one, on === true));
  });
  answer("open-at-login", (on: unknown) => openAtLogin(on === true));
  answer("sign-in", () => signIn.begin());
  answer("show-chrome", (asked: unknown) => {
    const bot = chromes.all.find(({ id }) => id === asked);
    if (bot) showChrome(bot);
  });

  pages.setPermissionRequestHandler((_contents, permission, decide, { requestingUrl }) => decide(ALLOWED.has(permission) && window.isOurs(requestingUrl)));
  pages.setPermissionCheckHandler((_contents, permission, origin) => ALLOWED.has(permission) && window.isOurs(origin));
  pages.cookies.on("changed", (_event, cookie, cause, removed) => {
    if (cookie.name !== SESSION_COOKIE || cause === "overwrite") return;
    if (!removed) return link.start();
    link.stop();
    chromes.lent(false);
  });
  powerMonitor.on("suspend", () => link.stop());
  powerMonitor.on("resume", () => link.start());

  Menu.setApplicationMenu(applicationMenu({ show: (path) => window.show(path) }));
  const item = menuBarItem({ state, show: (path) => window.show(path), lend, openAtLogin, chromes: () => chromes.all, showChrome });
  if (app.isPackaged) app.setAsDefaultProtocolClient("bucky");
  app.on("open-url", (event, url) => {
    event.preventDefault();
    signIn.came(url);
    window.show();
  });
  app.on("activate", () => window.show());
  app.on("window-all-closed", () => {});
  app.on("second-instance", () => window.show());
  app.on("before-quit", () => {
    window.leaving = true;
    item.destroy();
    link.stop();
    chromes.end();
    connection.stop();
    settings.write();
  });

  connection.start();
  if (!app.getLoginItemSettings().wasOpenedAtLogin) window.show();
  void promisify(execFile)("/usr/sbin/scutil", ["--get", "ComputerName"]).then(({ stdout }) => {
    name = stdout.trim() || name;
    link.say();
  }, () => {});
}

if (app.requestSingleInstanceLock()) void app.whenReady().then(start);
else app.quit();
