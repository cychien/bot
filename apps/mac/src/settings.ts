import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { siteOf } from "../../../services/box/src/companion/site.ts";
import { type Lent, lent } from "../../../services/chat/src/wire.ts";

export interface Kept {
  /** This computer's id for the Desk, made once. */
  id: string;
  /** Whose word it is what this computer lends: the account that was signed in. */
  account: string | null;
  lends: Lent[];
  /** Whether the owner was asked about their connection. */
  asked: boolean;
  /** Where the window was. */
  window: { x: number; y: number; width: number; height: number } | null;
  /** What the bots used of the connection on one day, by site. */
  used: { day: string; sites: Record<string, number> };
}

const COUNTED_WITHIN_MS = 5_000;

/** What the app keeps on this computer between its runs. */
export class Settings {
  private readonly path: string;
  private kept: Kept;
  private counting: NodeJS.Timeout | null = null;

  constructor(path: string) {
    this.path = path;
    let kept: Partial<Kept> = {};
    try {
      kept = JSON.parse(readFileSync(path, "utf8")) as Partial<Kept>;
    } catch {
      // A first run.
    }
    this.kept = { id: kept.id ?? randomUUID(), account: kept.account ?? null, lends: lent(kept.lends) ?? [], asked: kept.asked === true, window: kept.window ?? null, used: kept.used ?? { day: "", sites: {} } };
    if (!kept.id) this.set({});
  }

  get value(): Readonly<Kept> {
    return this.kept;
  }

  set(change: Partial<Kept>): void {
    this.kept = { ...this.kept, ...change };
    this.write();
  }

  write(): void {
    if (this.counting) clearTimeout(this.counting);
    this.counting = null;
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(`${this.path}.new`, JSON.stringify(this.kept));
    renameSync(`${this.path}.new`, this.path);
  }

  /** Starts anew for another account, and says whether it did. */
  belongTo(account: string | null): boolean {
    if (account === this.kept.account) return false;
    this.set({ account, lends: [], asked: false, used: { day: "", sites: {} } });
    return true;
  }

  lend(what: Lent, on: boolean): void {
    const others = this.kept.lends.filter((lent) => lent !== what);
    this.set({ lends: on ? [...others, what] : others, ...(what === "network" ? { asked: true } : {}) });
  }

  used(host: string, bytes: number): void {
    const day = today();
    const sites = this.kept.used.day === day ? this.kept.used.sites : {};
    const site = siteOf(host) ?? host;
    this.kept = { ...this.kept, used: { day, sites: { ...sites, [site]: (sites[site] ?? 0) + bytes } } };
    this.counting ??= setTimeout(() => this.write(), COUNTED_WITHIN_MS);
  }

  usedToday(): { bytes: number; sites: { site: string; bytes: number }[] } {
    const { day, sites } = this.kept.used;
    const used = day === today() ? Object.entries(sites).map(([site, bytes]) => ({ site, bytes })) : [];
    return { bytes: used.reduce((all, { bytes }) => all + bytes, 0), sites: used.sort((a, b) => b.bytes - a.bytes) };
  }
}

const today = () => new Date().toLocaleDateString("en-CA");
