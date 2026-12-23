// The sites that refuse this machine's address, as many refuse every data center's. Chrome reaches them through the owner's
// computer, where the owner lends its connection (companion/companion.ts), and every other site as always.
//
// A policy file tells Chrome, which takes it while it runs. A site stays on the list once it opened that way, so that
// somebody signed in there does not come from two places in turn.
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { type AddressInfo, type Server, isIP } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { Companion } from "../companion/companion.ts";
import { socks } from "../companion/socks.ts";
import { PROXY_PORT, type System, guard } from "./desktop.ts";

const POLICIES = "/etc/opt/chrome/policies";
/** Chrome takes a policy file within a second when it was not written just now, and after five more when it was. */
const TAKEN_MS = 1_000;
/** After a box that is replaced, its port takes a moment to come free. */
const TRY_AGAIN_MS = 3_000;
/** How long a site that also refused the owner's connection is left alone. */
const BARRED_MS = 24 * 60 * 60_000;
/** Under a country's domain these are not sites, but hold some. */
const SHARED = new Set(["ac", "co", "com", "edu", "go", "gov", "idv", "ne", "net", "or", "org"]);
const AT_HOME = new Set(["local", "localhost", "internal", "lan", "home", "arpa"]);

/** `www.shop.com.tw` belongs to `shop.com.tw`. Null for what is not a site on the internet. */
export function siteOf(host: string): string | null {
  const labels = host.toLowerCase().replace(/\.$/, "").split(".");
  const [second, top] = labels.slice(-2);
  if (!second || !top || isIP(host) || AT_HOME.has(top)) return null;
  const site = labels.slice(top.length === 2 && SHARED.has(second) ? -3 : -2);
  return site.length === 2 && top.length === 2 && SHARED.has(second) ? null : site.join(".");
}

/** Never straight to the site instead: it would see the same person come from two places. */
export const script = (sites: readonly string[], port: number) => `function FindProxyForURL(url, host) {
  return ${JSON.stringify(sites)}.some(function (site) { return host === site || dnsDomainIs(host, "." + site); }) ? "SOCKS5 127.0.0.1:${port}" : "DIRECT";
}`;

interface Kept {
  /** Each site, and whether it opened through the owner's computer. */
  sites: Record<string, boolean>;
  /** Until when a site is left alone. */
  barred: Record<string, number>;
}

export class Detours {
  private kept: Kept;
  private server: Server | null = null;
  private port = PROXY_PORT;
  private triedAt = 0;
  private written: Promise<void> = Promise.resolve();
  /** The sites that Chrome came here for. */
  private readonly came = new Set<string>();
  private readonly folder: string;
  private readonly system: Pick<System, "run">;
  private readonly companion: Companion;
  private readonly policies: string;
  private readonly wanted: number;
  private readonly takenMs: number;
  private readonly now: () => number;

  constructor(home: string, system: Pick<System, "run">, companion: Companion, { policies = POLICIES, port = PROXY_PORT, takenMs = TAKEN_MS, now = Date.now } = {}) {
    this.folder = join(home, ".agents", "box", "desktop");
    this.system = system;
    this.companion = companion;
    this.policies = policies;
    this.wanted = port;
    this.takenMs = takenMs;
    this.now = now;
    this.kept = this.read();
  }

  get on(): boolean {
    return this.companion.lends.includes("network");
  }

  /** What the owner lends has changed. Nothing is left of the list once they stopped. */
  async lent(): Promise<void> {
    if (this.on) return this.look();
    this.server?.close();
    this.server = null;
    this.kept = { sites: {}, barred: {} };
    this.keep();
    await this.tellChrome();
  }

  has(site: string): boolean {
    return site in this.kept.sites;
  }

  /** Whether the site ever opened through the owner's computer. */
  opens(site: string): boolean {
    return this.kept.sites[site] === true;
  }

  opened(site: string): void {
    if (!this.has(site) || this.opens(site)) return;
    this.kept.sites[site] = true;
    this.keep();
  }

  barred(site: string): boolean {
    return (this.kept.barred[site] ?? 0) > this.now();
  }

  /** Has Chrome reach the site through the owner's computer from now on. */
  async take(site: string): Promise<void> {
    if (!this.has(site)) {
      this.came.delete(site);
      this.kept.sites[site] = false;
      this.keep();
      await this.tellChrome();
    }
    await delay(this.takenMs);
  }

  /** The site refused the owner's connection as well, so there is nothing to gain. */
  async leave(site: string): Promise<void> {
    delete this.kept.sites[site];
    this.kept.barred = { ...Object.fromEntries(Object.entries(this.kept.barred).filter(([, until]) => until > this.now())), [site]: this.now() + BARRED_MS };
    this.keep();
    await this.tellChrome();
  }

  /** Whether Chrome came this way for the site, which takes it a moment to learn of. */
  taken(site: string): boolean {
    return this.came.has(site);
  }

  close(): void {
    this.server?.close();
  }

  /** Takes Chrome's connections while the owner lends theirs. */
  async look(): Promise<void> {
    if (this.server || !this.on || this.now() - this.triedAt < TRY_AGAIN_MS) return;
    this.triedAt = this.now();
    const server = (this.server = socks((host, port) => this.connect(host, port)));
    try {
      await this.system.run("sudo", ["-n", "nft", "-f", "-"], { input: guard(userInfo().uid) });
      await once(server.listen(this.wanted, "127.0.0.1"), "listening");
      this.port = (server.address() as AddressInfo).port;
      await this.tellChrome();
    } catch (error) {
      this.server = null;
      console.error("box: detours:", error);
    }
  }

  private async connect(host: string, port: number): Promise<Duplex> {
    const site = siteOf(host);
    if (!site || !this.has(site)) throw new Error("not on the list");
    this.came.add(site);
    return this.companion.open("network", `tcp:${host}:${port}`);
  }

  private tellChrome(): Promise<void> {
    this.written = this.written.then(() => this.write()).catch((error) => console.error("box: detours:", error));
    return this.written;
  }

  private async write(): Promise<void> {
    const sites = Object.keys(this.kept.sites);
    const file = join(this.policies, "managed", "bucky-detours.json");
    const pac = `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(script(sites, this.port)).toString("base64")}`;
    const policy = sites.length ? JSON.stringify({ ProxySettings: { ProxyMode: "pac_script", ProxyPacUrl: pac } }) : null;
    if (policy === (existsSync(file) ? readFileSync(file, "utf8") : null)) return;
    if (policy === null) return this.system.run("sudo", ["-n", "rm", "-f", file]);
    const [draft, beside] = [join(this.folder, "bucky-detours.json"), join(this.policies, "bucky-detours.new")];
    writeFileSync(draft, policy);
    utimesSync(draft, 0, 0);
    await this.system.run("sudo", ["-n", "install", "-p", "-m", "644", draft, beside]);
    await this.system.run("sudo", ["-n", "mv", beside, file]);
  }

  private read(): Kept {
    try {
      return JSON.parse(readFileSync(join(this.folder, "detours.json"), "utf8"));
    } catch {
      return { sites: {}, barred: {} };
    }
  }

  private keep(): void {
    const file = join(this.folder, "detours.json");
    if (!this.on) return rmSync(file, { force: true });
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.new`, JSON.stringify(this.kept));
    renameSync(`${file}.new`, file);
  }
}
