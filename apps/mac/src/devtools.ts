// The DevTools of a bot's Chrome (chrome.ts), as the bot's machine reaches them: the same addresses and messages as those
// of any Chrome, with everything that is not a website left out and every command checked (allowed.ts).
import { type IncomingMessage, type ServerResponse, STATUS_CODES, createServer } from "node:http";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { Cdp } from "../../../services/box/src/desktop/cdp.ts";
import { type Command, judge, webAddress } from "./allowed.ts";

/** A picture of a long page is one message. */
const LARGEST = 256 << 20;
/** What waits for the bot's machine before Chrome is asked to wait too. */
const HELD_BYTES = 8 << 20;
/** Commands of its own in a bot's session have ids that no library comes to. */
const OWN_ID = 1 << 30;
const TARGET_EVENT = /^\{"method":"Target\./;
/** What shows that a bot is at a page. Libraries only look at every other one as well. */
const AT_WORK = /^(Input\.\w+|Page\.(navigate\w*|reload|bringToFront)|Target\.activateTarget)$/;
/** How long after its start Chrome may take to bring its pages back. */
const RESTORED_WITHIN_MS = 3_000;
const LOOK_MS = 50;
/** The session that a message of Chrome's is about, which is the last that it says. */
const SESSION = /"sessionId":"(\w+)"\}$/;
const SESSION_LENGTH = 64;

interface TargetInfo {
  targetId: string;
  type: string;
  url: string;
}

interface Message {
  id?: number;
  method?: string;
  params?: { sessionId?: string; targetId?: string; targetInfo?: TargetInfo; waitingForDebugger?: boolean };
  result?: { targetInfos?: TargetInfo[]; targetId?: string };
  sessionId?: string;
}

/** The kinds of target that websites have. Every other is a part of Chrome itself. */
const OF_WEBSITES = new Set(["page", "tab", "iframe", "worker", "shared_worker", "service_worker"]);
const isWeb = ({ type, url }: Pick<TargetInfo, "type" | "url">) => type === "browser" || (OF_WEBSITES.has(type) && webAddress(url) !== null);

export class DevTools {
  /** When somebody last used it. */
  usedAt = Date.now();
  /** The address of the page that the bot was at last, also in an earlier run of Chrome. */
  page: string | null;
  private readonly port: number;
  private readonly chrome: Cdp;
  private readonly targets = new Map<string, TargetInfo>();
  private readonly guests = new Set<Guest>();
  private readonly since = Date.now();
  /** The page that was brought to the front last, as far as is known. */
  private front: string | null = null;
  /** The page that the bot opened, or did something at, last, while it is open. */
  private current: string | null = null;
  private readonly server = createServer((request, response) => {
    this.answer(request, response).catch(() => response.headersSent || response.writeHead(500).end());
  });
  private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: LARGEST });

  private constructor(port: number, chrome: Cdp, page: string | null) {
    this.port = port;
    this.chrome = chrome;
    this.page = page;
    chrome.heard = (method, { targetInfo, targetId }: NonNullable<Message["params"]>) => {
      if (targetInfo) this.targets.set(targetInfo.targetId, targetInfo);
      if (targetInfo && targetInfo.targetId === this.current) this.page = targetInfo.url;
      if (method === "Target.targetCreated" || method === "Target.targetDestroyed") this.front = null;
      if (method === "Target.targetDestroyed") {
        this.targets.delete(targetId!);
        if (targetId === this.current) this.current = null;
      }
    };
    this.server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => void this.upgrade(request, socket, head));
  }

  /** Those of the Chrome that listens at `port`, or null when it does not answer. */
  static async of(port: number, page: string | null = null): Promise<DevTools | null> {
    const chrome = await Cdp.connect(port);
    if (!chrome) return null;
    const devtools = new DevTools(port, chrome, page);
    await Promise.all([chrome.call("Browser.setDownloadBehavior", { behavior: "deny" }), chrome.call("Target.setDiscoverTargets", { discover: true })]);
    return devtools;
  }

  get inUse(): boolean {
    return this.guests.size > 0;
  }

  /** A connection of the bot's machine. */
  take(stream: Duplex): void {
    this.usedAt = Date.now();
    stream.on("error", () => {});
    this.server.emit("connection", stream);
  }

  /** The bot is at this now. A frame of another website is a target as well, but no page to show. */
  at(targetId: string): void {
    const target = this.targets.get(targetId);
    if (target?.type === "iframe") return;
    this.current = targetId;
    if (target) this.page = target.url;
  }

  /** Has the window show the page that the bot is at, or the one that it was at before Chrome ran anew. Without any page
   * left it shows a new one, for there is no window otherwise. */
  async present(): Promise<void> {
    const pages = () => [...this.targets.values()].filter(({ type }) => type === "page");
    const its = () => this.current ?? pages().find(({ url }) => url === this.page)?.targetId;
    while (!(this.page ? its() : pages().length) && Date.now() - this.since < RESTORED_WITHIN_MS) await delay(LOOK_MS);
    const targetId = its();
    if (targetId) {
      await this.chrome.call("Target.activateTarget", { targetId });
      this.front = targetId;
    } else if (!pages().length) await this.chrome.call("Target.createTarget", { url: "chrome://newtab/" });
  }

  close(): void {
    for (const guest of this.guests) guest.end();
    this.chrome.close();
  }

  /** Only programs may come, as Chrome has it: a website that the bot's machine shows could reach this port of it as well. */
  private static isProgram({ headers: { host = "", origin } }: IncomingMessage): boolean {
    return origin === undefined && /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host);
  }

  private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { method, url = "", headers } = request;
    if (!DevTools.isProgram(request)) return void response.writeHead(403).end();
    const [asked, query] = url.split(/\?(.*)/s) as [string, string | undefined];
    const path = asked.replace(/\/$/, "");
    const [, action, id] = /^\/json\/(activate|close)\/(\w+)$/.exec(path) ?? [];
    const say = (status: number, body: object | string) => response.writeHead(status, { "content-type": "application/json; charset=UTF-8" }).end(typeof body === "string" ? body : JSON.stringify(body, null, 2));
    const here = <T>(told: T) => JSON.parse(JSON.stringify(told).replaceAll(`127.0.0.1:${this.port}`, headers.host ?? `127.0.0.1:${this.port}`)) as T;

    if (path === "/json/version" || path === "/json/protocol") return void say(200, here(await this.ask<object>(path)));
    if (path === "/json" || path === "/json/list") return void say(200, here(await this.pages()));
    if (path === "/json/new" && method === "PUT") {
      const verdict = judge({ id: 0, method: "Target.createTarget", params: { url: decodeURIComponent(query ?? "") } });
      if (!("pass" in verdict)) return void say(403, "refuse" in verdict ? verdict.refuse : "");
      const { targetId } = await this.chrome.call<{ targetId: string }>("Target.createTarget", verdict.pass.params);
      this.at(targetId);
      return void say(200, here((await this.pages()).find((page) => page.id === targetId) ?? { id: targetId }));
    }
    if (action && id && (await this.sees(id))) {
      if (action === "activate") this.at(id);
      await this.chrome.call(action === "close" ? "Target.closeTarget" : "Target.activateTarget", { targetId: id });
      return void say(200, action === "close" ? "Target is closing" : "Target activated");
    }
    say(404, STATUS_CODES[404]!);
  }

  private async upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const [, kind, id] = /^\/devtools\/(browser|page)\/([\w-]+)$/.exec(request.url ?? "") ?? [];
    if (!DevTools.isProgram(request)) return void socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
    if (!id || (kind === "page" && !(await this.sees(id).catch(() => false)))) return void socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
    this.sockets.handleUpgrade(request, socket, head, (near) => {
      const guest = new Guest(near, new WebSocket(`ws://127.0.0.1:${this.port}${request.url}`, { maxPayload: LARGEST, perMessageDeflate: false }), kind === "page" ? id : null, this);
      this.guests.add(guest);
      near.once("close", () => {
        this.guests.delete(guest);
        this.usedAt = Date.now();
      });
    });
  }

  /** Whether the target went to something else than a website, such as a file that the owner opened in its tab. */
  left(targetId: string): boolean {
    const info = this.targets.get(targetId);
    return !!info && !isWeb(info);
  }

  /** Whether a bot may know of the target, which Chrome may not have told of yet. */
  async sees(targetId: string): Promise<boolean> {
    const info = this.targets.get(targetId) ?? (await this.chrome.call<{ targetInfo: TargetInfo }>("Target.getTargetInfo", { targetId }).catch(() => null))?.targetInfo;
    return !!info && isWeb(info);
  }

  /** Whether the page is not in front of its window yet, as far as is known. It is from now on. */
  toFront(targetId: string): boolean {
    if (this.front === targetId) return false;
    this.front = targetId;
    return true;
  }

  private async ask<T>(path: string): Promise<T> {
    return (await (await fetch(`http://127.0.0.1:${this.port}${path}`)).json()) as T;
  }

  private async pages(): Promise<{ id: string; type: string; url: string }[]> {
    return (await this.ask<{ id: string; type: string; url: string }[]>("/json/list")).filter(isWeb);
  }
}

/** One conversation of the bot's machine with Chrome. */
class Guest {
  private readonly near: WebSocket;
  private readonly far: WebSocket;
  /** The page it is about, where it is about one alone. */
  private readonly page: string | null;
  private readonly devtools: DevTools;
  /** The target that each is about. */
  private readonly sessions = new Map<string, string>();
  /** What is done with the answer to a command before the bot has it. */
  private readonly answers = new Map<number, (result: NonNullable<Message["result"]>) => void>();
  /** What it was told of. */
  private readonly shown = new Set<string>();
  private own = OWN_ID;
  private turn: Promise<void> = Promise.resolve();

  constructor(near: WebSocket, far: WebSocket, page: string | null, devtools: DevTools) {
    this.near = near;
    this.far = far;
    this.page = page;
    this.devtools = devtools;
    near.on("error", () => {});
    far.on("error", () => {});
    near.on("close", () => far.close());
    far.on("close", () => near.close());
    const open = new Promise((ready) => far.once("open", ready));
    if (page) void open.then(() => this.settle());
    near.on("message", (data) => {
      this.turn = this.turn.then(() => open).then(() => this.fromBot(JSON.parse(String(data)) as Command)).catch(() => near.close(1007));
    });
    far.on("message", (data) => this.fromChrome(String(data)));
  }

  end(): void {
    this.near.terminate();
    this.far.terminate();
  }

  private async fromBot(command: Command): Promise<void> {
    const { id, method, params, sessionId } = command;
    this.devtools.usedAt = Date.now();
    const reply = (what: object) => this.tell(JSON.stringify({ id, ...what, ...(sessionId ? { sessionId } : {}) }));
    const verdict = judge(command);
    if ("answer" in verdict) return reply({ result: verdict.answer });
    if ("refuse" in verdict) return reply({ error: { code: -32000, message: verdict.refuse } });
    if (sessionId && !this.sessions.has(sessionId)) return reply({ error: { code: -32001, message: "Session with given id not found." } });
    const about = sessionId ? this.sessions.get(sessionId) : this.page;
    const named = [about, params?.targetId].filter((target) => typeof target === "string");
    for (const target of named) if (!(await this.devtools.sees(target))) return reply({ error: { code: -32000, message: "This is not a website." } });
    const target = String(params?.targetId ?? about);
    if (AT_WORK.test(method)) this.devtools.at(target);
    if (method === "Page.bringToFront" || method === "Target.activateTarget") if (!this.devtools.toFront(target)) return reply({ result: {} });
    if (method === "Target.createTarget") this.answers.set(id, ({ targetId }) => this.devtools.at(targetId!));
    if (method === "Target.getTargets") this.answers.set(id, (result) => (result.targetInfos = result.targetInfos!.filter(isWeb)));
    this.ask(verdict.pass);
  }

  private fromChrome(text: string): void {
    if (TARGET_EVENT.test(text)) return this.onTarget(JSON.parse(text) as Message, text);
    const about = this.sessions.get(SESSION.exec(text.slice(-SESSION_LENGTH))?.[1] ?? "") ?? this.page;
    if (about && this.devtools.left(about)) return;
    const id = Number(/^\{"id":(\d+)/.exec(text)?.[1] ?? -1);
    if (id > OWN_ID) return;
    const act = this.answers.get(id);
    if (!act) return this.tell(text);
    this.answers.delete(id);
    const message = JSON.parse(text) as Message;
    if (message.result) act(message.result);
    this.tell(JSON.stringify(message));
  }

  /** Lets the bot know of websites alone, and lets go of anything else that Chrome attached it to. */
  private onTarget({ method, params = {}, sessionId: parent }: Message, text: string): void {
    const { sessionId, targetInfo, targetId } = params;
    if (method === "Target.attachedToTarget") {
      if (isWeb(targetInfo!)) {
        this.sessions.set(sessionId!, targetInfo!.targetId);
        if (targetInfo!.type === "page") this.settle(sessionId);
        return this.tell(text);
      }
      this.ask({ id: ++this.own, method: "Runtime.runIfWaitingForDebugger", sessionId });
      return this.ask({ id: ++this.own, method: "Target.detachFromTarget", params: { sessionId }, sessionId: parent });
    }
    if (method === "Target.detachedFromTarget") return this.sessions.delete(sessionId!) ? this.tell(text) : undefined;
    const target = targetInfo?.targetId ?? targetId!;
    if (targetInfo && isWeb(targetInfo)) this.shown.add(target);
    else if (targetInfo || !this.shown.has(target)) return;
    if (method === "Target.targetDestroyed") this.shown.delete(target);
    this.tell(text);
  }

  /** While a bot is at a page it works as if it were looked at, for it is mostly behind other windows or tabs, where
   * websites stand still. And neither macOS's dialog to pick a file nor the one for a passkey comes up for the owner. */
  private settle(sessionId?: string): void {
    const settings: [string, object][] = [["Emulation.setFocusEmulationEnabled", { enabled: true }], ["Page.setInterceptFileChooserDialog", { enabled: true }], ["WebAuthn.enable", {}]];
    for (const [method, params] of settings) this.ask({ id: ++this.own, method, params: params as Command["params"], sessionId });
  }

  private ask(command: Command): void {
    if (this.far.readyState === WebSocket.OPEN) this.far.send(JSON.stringify(command));
  }

  private tell(text: string): void {
    if (this.near.readyState !== WebSocket.OPEN) return;
    this.near.send(text, () => this.near.bufferedAmount < HELD_BYTES && this.far.isPaused && this.far.resume());
    if (this.near.bufferedAmount >= HELD_BYTES) this.far.pause();
  }
}
