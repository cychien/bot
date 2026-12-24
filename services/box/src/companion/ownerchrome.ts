// The Chrome that this bot has on its owner's computer (apps/mac), for the sites that turn away whoever is not at a real
// computer in a home. Its debugging port is here as well, so what drives the Chrome of this machine drives that one too.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { type Socket, createServer } from "node:net";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Cdp } from "../desktop/cdp.ts";
import { refused, settled, tidy } from "../desktop/chrome.ts";
import { OWNERS_CDP_PORT, type System } from "../desktop/desktop.ts";
import { GuardedPort } from "../desktop/port.ts";
import type { Visit } from "../desktop/visits.ts";
import type { Companion } from "./companion.ts";
import { siteOf } from "./site.ts";

/** That computer may have to start Chrome first, and after an update of it macOS looks at all of it before. */
const STARTS_WITHIN_MS = 25_000;
/** It is far away, and some sites look at a visitor for a while before they let them in. */
const LOADS_WITHIN_MS = 12_000;
/** Each page takes room in the memory of a computer that somebody works on. */
const KEPT = 4;

export class OwnerChrome {
  /** The sites that opened there after they turned this machine away. */
  private readonly sites: Set<string>;
  private readonly folder: string;
  private readonly companion: Pick<Companion, "lends" | "has" | "open">;
  private readonly port: GuardedPort;

  constructor(home: string, system: Pick<System, "run">, companion: Pick<Companion, "lends" | "has" | "open">, port = OWNERS_CDP_PORT) {
    this.folder = join(home, ".agents", "box", "desktop");
    this.companion = companion;
    this.port = new GuardedPort(port, system);
    this.sites = new Set(this.read());
  }

  get lent(): boolean {
    return this.companion.lends.includes("chrome");
  }

  get here(): boolean {
    return this.companion.has("chrome");
  }

  /** Takes connections while the owner lends it. */
  async look(): Promise<void> {
    if (!this.lent) return this.port.close();
    await this.port.open(() => createServer({ allowHalfOpen: true }, (socket) => void this.lead(socket)));
  }

  /** What `url` shows: on this machine, as `here` opens it, or there when the site turns this machine away. */
  async visit(url: string, here: () => Promise<Visit | null>): Promise<Visit | null> {
    const site = siteOf(new URL(url).hostname);
    const known = site !== null && this.sites.has(site) && this.here ? await this.open(url) : null;
    if (known) return known;
    const visit = await here();
    if (!visit || !refused(visit.page) || !this.here) return visit;
    const there = await this.open(url);
    if (there && site && !refused(there.page)) this.keep(site);
    return there ?? visit;
  }

  /** Opens it there. Null when that Chrome did not answer. */
  async open(url: string): Promise<Visit | null> {
    await this.look();
    const chrome = await Cdp.connect(this.port.at, STARTS_WITHIN_MS);
    if (!chrome) return null;
    try {
      const { targetId } = await chrome.call<{ targetId: string }>("Target.createTarget", { url });
      const page = await settled(chrome, targetId, (page) => page.loaded && !refused(page), LOADS_WITHIN_MS);
      return page && { page, way: "there" };
    } catch {
      return null;
    } finally {
      chrome.close();
      void tidy(this.port.at, KEPT);
    }
  }

  close(): void {
    this.port.close();
  }

  private async lead(socket: Socket): Promise<void> {
    socket.on("error", () => {});
    try {
      await pipeline(socket, await this.companion.open("chrome", "devtools"), socket);
    } catch {
      socket.destroy();
    }
  }

  private read(): string[] {
    try {
      return JSON.parse(readFileSync(join(this.folder, "owners-chrome.json"), "utf8"));
    } catch {
      return [];
    }
  }

  private keep(site: string): void {
    this.sites.add(site);
    const file = join(this.folder, "owners-chrome.json");
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.new`, JSON.stringify([...this.sites]));
    renameSync(`${file}.new`, file);
  }
}
