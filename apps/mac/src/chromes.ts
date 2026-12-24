// The Chromes that the bots have on this computer while its owner lends them: one for each bot, which runs while it is
// used and comes back with its pages and sign-ins. All that they load comes through here, so that no website can lead one
// to another device at home (lender.ts).
import { once } from "node:events";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo, Server, Socket } from "node:net";
import { join } from "node:path";
import type { Asked } from "../../../services/box/src/companion/mux.ts";
import { socks } from "../../../services/box/src/companion/socks.ts";
import type { Caller } from "../../../services/chat/src/computerwire.ts";
import { Chrome, Copy, endLeft } from "./chrome.ts";
import type { Front } from "./front.ts";

const LOOK_MS = 60_000;
/** Its pages take room in the memory of a computer that somebody works on. */
const KEPT_MS = 30 * 60_000;
/** A profile holds sign-ins, and its bot may be long gone. */
const FORGOTTEN_MS = 60 * 24 * 60 * 60_000;
const KEY = /^[a-z0-9-]{1,80}$/;
/** In a profile, what is known of it while its Chrome does not run. */
const KEPT = "bot.json";

interface Kept {
  bot: Caller;
  page: string | null;
}

interface Running {
  bot: Caller;
  chrome: Promise<Chrome>;
  begun: Chrome | null;
  pid: number | null;
}

export interface ChromesParts {
  /** Where the copy of Chrome and the bots' profiles are kept. */
  folder: string;
  /** A connection to a website, if the owner lends one now. */
  reach(host: string, port: number): Promise<Socket>;
  front: Pick<Front, "start" | "stop" | "behind" | "show" | "shown">;
  /** Another bot has its Chrome open, or one no more. */
  changed(): void;
  copy?: Pick<Copy, "path" | "installed" | "make">;
  start?: typeof Chrome.start;
}

export class Chromes {
  private readonly parts: Required<ChromesParts>;
  private readonly profiles: string;
  private readonly running = new Map<string, Running>();
  private readonly loading = new Set<Socket>();
  /** Until then a Chrome of before may still run. */
  private ready: Promise<unknown>;
  private proxy: Promise<Server> | null = null;
  private looking: NodeJS.Timeout | null = null;

  constructor(parts: ChromesParts) {
    this.parts = { copy: new Copy(parts.folder), start: Chrome.start, ...parts };
    this.profiles = join(parts.folder, "profiles");
    mkdirSync(this.profiles, { recursive: true });
    this.ready = Promise.all(readdirSync(this.profiles).map((key) => endLeft(join(this.profiles, key))));
  }

  get installed(): boolean {
    return this.parts.copy.installed !== null;
  }

  /** The bots whose Chrome runs now. */
  get open(): Caller[] {
    return [...this.running.values()].map(({ bot }) => bot);
  }

  /** All that have one, whether it runs or not. */
  get all(): Caller[] {
    return this.looking ? this.kept().map(({ bot }) => bot) : [];
  }

  /** Whether the owner lends it. All is ready for the bots before the first of them comes. */
  lent(on: boolean): void {
    if (on === (this.looking !== null)) return;
    if (!on) return void this.end();
    this.parts.front.start();
    this.looking = setInterval(() => void this.look(), LOOK_MS);
    void this.look();
  }

  /** A connection of a bot's machine to the DevTools of its Chrome. */
  async asked(bot: Caller, { accept, refuse }: Asked): Promise<void> {
    if (!this.looking || !KEY.test(bot.key)) return refuse("not allowed");
    try {
      const { devtools } = await this.of(bot);
      devtools.take(accept());
    } catch (error) {
      refuse((error as Error).message);
    }
  }

  /** Brings a bot's Chrome before everything else, for the owner. */
  async show(bot: Caller): Promise<void> {
    const { devtools } = await this.of(bot);
    const pid = this.running.get(bot.key)?.pid;
    // Before its window comes up, which is otherwise taken for the bot's doing and put behind again.
    if (pid) this.parts.front.show(pid);
    await devtools.present();
  }

  /** Lets go of what is being loaded, as when the owner's connection is now a phone's. */
  pause(): void {
    for (const socket of this.loading) socket.destroy();
  }

  /** Ends all of them. Their pages come back when their bots do. */
  end(): void {
    if (this.looking) clearInterval(this.looking);
    this.looking = null;
    void this.proxy?.then((server) => server.close());
    this.proxy = null;
    this.pause();
    const running = [...this.running.values()].map((one) => {
      if (one.begun) this.keep(one.bot, one.begun.devtools.page);
      return one.chrome.then((chrome) => chrome.end(), () => {});
    });
    this.running.clear();
    this.ready = Promise.all([this.ready, ...running]);
    this.parts.front.stop();
    this.parts.changed();
  }

  /** Nothing of one account's bots is left for another's. */
  forget(): void {
    this.end();
    this.ready = this.ready.then(() => {
      for (const key of readdirSync(this.profiles)) rmSync(join(this.profiles, key), { recursive: true, force: true });
    });
  }

  private of(bot: Caller): Promise<Chrome> {
    const running = this.running.get(bot.key);
    if (running) return running.chrome;
    const one: Running = { bot, begun: null, pid: null, chrome: this.begin(bot, (pid) => {
      one.pid = pid;
      this.tellFront();
      this.parts.changed();
    }) };
    this.running.set(bot.key, one);
    const gone = () => {
      if (this.running.get(bot.key) === one) {
        if (one.begun) this.keep(bot, one.begun.devtools.page);
        this.running.delete(bot.key);
      }
      this.tellFront();
      this.parts.changed();
    };
    one.chrome.then((chrome) => {
      one.begun = chrome;
      void chrome.ended.then(gone);
    }, gone);
    return one.chrome;
  }

  private async begin(bot: Caller, began: (pid: number) => void): Promise<Chrome> {
    await this.ready;
    if (this.running.size === 1) await this.parts.copy.make();
    const profile = join(this.profiles, bot.key);
    const page = this.kept().find((one) => one.bot.key === bot.key)?.page ?? null;
    mkdirSync(profile, { recursive: true });
    this.keep(bot, page);
    const { port } = (await (this.proxy ??= this.listen())).address() as AddressInfo;
    return this.parts.start({ app: this.parts.copy.path, profile, name: bot.name, page, proxy: port, began });
  }

  private keep(bot: Caller, page: string | null): void {
    writeFileSync(join(this.profiles, bot.key, KEPT), JSON.stringify({ bot, page } satisfies Kept));
  }

  private tellFront(): void {
    this.parts.front.behind([...this.running.values()].flatMap(({ pid }) => pid ?? []));
  }

  private async listen(): Promise<Server> {
    const server = socks((host, port) => this.parts.reach(host, port));
    server.on("connection", (socket) => {
      this.loading.add(socket);
      socket.once("close", () => this.loading.delete(socket));
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    return server;
  }

  /** The bots with a profile here, the one that used its last first. */
  private kept(): (Kept & { usedAt: number })[] {
    const all = readdirSync(this.profiles).flatMap((key) => {
      try {
        const file = join(this.profiles, key, KEPT);
        return [{ ...(JSON.parse(readFileSync(file, "utf8")) as Kept), usedAt: statSync(file).mtimeMs }];
      } catch {
        return [];
      }
    });
    return all.sort((one, other) => other.usedAt - one.usedAt);
  }

  private async look(): Promise<void> {
    for (const { chrome, pid } of this.running.values()) {
      const begun = await chrome.catch(() => null);
      if (!begun) continue;
      if (begun.devtools.inUse || this.parts.front.shown === pid) begun.devtools.usedAt = Date.now();
      else if (Date.now() - begun.devtools.usedAt > KEPT_MS) await begun.end();
    }
    if (this.running.size > 0) return;
    for (const { bot, usedAt } of this.kept()) {
      if (Date.now() - usedAt > FORGOTTEN_MS) rmSync(join(this.profiles, bot.key), { recursive: true, force: true });
    }
    if (this.installed) await this.parts.copy.make().catch((error) => console.error("chrome:", error));
  }
}
