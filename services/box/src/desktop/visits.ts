// What comes of every page that Chrome opens, whether the bot, a program of its, or the owner opened it. One that refuses
// this machine loads again through the owner's computer (detours.ts), so nobody has to know that it did.
import { setTimeout as delay } from "node:timers/promises";
import type { Companion } from "../companion/companion.ts";
import { Cdp } from "./cdp.ts";
import { LOAD_MS, LOOK_MS, type Opened, type Page, SHOWN, refused } from "./chrome.ts";
import { type Detours, siteOf } from "./detours.ts";

/** How a page came: as always, or through the owner's computer. `away` waits for that computer, and `refused` has no way
 * left. */
export type Way = "direct" | "owner" | "away" | "refused";

export interface Visit {
  page: Page;
  way: Way;
}

/** Chrome's word for a proxy that did not get it there. */
const NO_WAY = "ERR_SOCKS_CONNECTION_FAILED";
/** How often a page may load anew before what it shows counts: Chrome may need a moment to learn of a detour. */
const LOADS = 4;
/** One that keeps going elsewhere is not followed for longer. */
const FOLLOWED_MS = 40_000;

interface Tab {
  url: string;
  attached: boolean;
  visit: Promise<Visit | null> | null;
  /** It went on while it was looked at. */
  moved: boolean;
  /** The site that it cannot show until the owner's computer is there. */
  waits: string | null;
}

interface TargetInfo {
  targetId: string;
  type: string;
  url: string;
  attached: boolean;
}

export class Visits {
  /** Hears of the site that waits for the owner's computer, or that none does any more. */
  waiting: (site: string | null) => void = () => {};
  private chrome: Cdp | null = null;
  private connecting: Promise<void> | null = null;
  private readonly tabs = new Map<string, Tab>();
  private readonly port: number;
  private readonly companion: Companion;
  private readonly detours: Detours;

  constructor(port: number, companion: Companion, detours: Detours) {
    this.port = port;
    this.companion = companion;
    this.detours = detours;
  }

  /** The box's own connections to Chrome's debugging port. */
  get connections(): number {
    return this.chrome ? 1 : 0;
  }

  get waits(): string | null {
    return [...this.tabs.values()].find(({ waits }) => waits !== null)?.waits ?? null;
  }

  /** Follows Chrome while it runs and the owner lends their connection. */
  look(): Promise<void> {
    if (!this.detours.on) this.close();
    else if (!this.chrome) return (this.connecting ??= this.connect().finally(() => (this.connecting = null)));
    return Promise.resolve();
  }

  /** What the owner lends has changed: pages that waited for it load again. */
  lent(): void {
    void this.look();
    if (!this.companion.has("network")) return;
    for (const [id, { waits }] of this.tabs) if (waits !== null) void this.visit(id);
  }

  /** What a page that `browse` opens shows in the end. */
  async open(browse: () => Promise<Opened>): Promise<Visit | null> {
    const { id, page } = await browse();
    await this.look();
    return (id && (await this.visit(id))) || (page && { page, way: "direct" });
  }

  /** What the tab shows in the end. */
  async visit(id: string): Promise<Visit | null> {
    const tab = this.tabs.get(id);
    if (!tab || !this.chrome) return null;
    return (tab.visit ??= this.settle(id, tab, this.chrome)
      .catch(() => null)
      .finally(() => {
        tab.visit = null;
        if (tab.moved) void this.visit(id);
      }));
  }

  close(): void {
    this.chrome?.close();
  }

  private async connect(): Promise<void> {
    const chrome = await Cdp.connect(this.port);
    if (!chrome) return;
    this.chrome = chrome;
    chrome.heard = (method, params: { targetInfo?: TargetInfo; targetId?: string }) => {
      if (method === "Target.targetDestroyed") this.gone(params.targetId!);
      else if (params.targetInfo?.type === "page" && /^Target\.target(Created|InfoChanged)$/.test(method)) this.went(params.targetInfo);
    };
    chrome.ended = () => {
      this.chrome = null;
      this.tabs.clear();
      this.waiting(null);
    };
    await chrome.call("Target.setDiscoverTargets", { discover: true }).catch(() => chrome.close());
  }

  /** Chrome tells of a tab whose page began, and of one that somebody began or stopped to drive. */
  private went({ targetId: id, url, attached }: TargetInfo): void {
    const tab = this.tabs.get(id);
    const driven = tab && tab.attached !== attached;
    this.tabs.set(id, Object.assign(tab ?? { visit: null, moved: false, waits: null }, { url, attached, moved: !!tab?.visit && (tab.moved || tab.url !== url) }));
    if (!driven) void this.visit(id);
  }

  private gone(id: string): void {
    this.tabs.delete(id);
    this.waiting(this.waits);
  }

  private async settle(id: string, tab: Tab, chrome: Cdp): Promise<Visit | null> {
    const { sessionId } = await chrome.call<{ sessionId: string }>("Target.attachToTarget", { targetId: id, flatten: true });
    const until = Date.now() + FOLLOWED_MS;
    try {
      let visit: Visit | null = null;
      for (let loads = 0, last = 0; loads < LOADS && Date.now() < until; ) {
        tab.moved = false;
        const page = await this.loaded(chrome, sessionId, last);
        if (page && !tab.moved) {
          const way = await this.judge(tab.url, page, tab.waits !== null, loads > 0);
          visit = { page, way: way ?? "refused" };
          if (way || (!tab.moved && (await sent(chrome, sessionId)))) break;
        }
        last = tab.moved ? 0 : (page?.since ?? 0);
        if (tab.moved) continue;
        if (!page) break;
        loads++;
        await chrome.call("Page.reload", {}, sessionId);
      }
      tab.waits = visit?.way === "away" ? siteOf(new URL(tab.url).hostname) : null;
      this.waiting(this.waits);
      return visit;
    } finally {
      await chrome.call("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  }

  /** The page after the one that began at `last`, once it has loaded, had the time to, or was refused for good. */
  private async loaded(chrome: Cdp, sessionId: string, last: number): Promise<Page | null> {
    const until = Date.now() + LOAD_MS;
    let page: Page | null = null;
    while (Date.now() < until) {
      const { result } = await chrome.call<{ result: { value?: Page } }>("Runtime.evaluate", { expression: SHOWN, returnByValue: true }, sessionId);
      if (result.value && result.value.since !== last) page = result.value;
      if (page && !page.checking && (page.loaded || (refused(page) && page.text))) break;
      await delay(LOOK_MS);
    }
    return page;
  }

  /** How the page came, or null when it shall load again. One that did not load `again` may be from before the detour. */
  private async judge(url: string, page: Page, waited: boolean, again: boolean): Promise<Way | null> {
    const { hostname, port } = new URL(url);
    const site = port ? null : siteOf(hostname);
    if (!site) return "direct";
    const no = refused(page);
    const here = this.companion.has("network");
    if (this.detours.has(site)) {
      if (page.error === NO_WAY) return here ? (waited ? null : "owner") : "away";
      if (this.detours.opens(site)) return "owner";
      if (this.detours.taken(site) && (again || !no)) {
        if (!no) this.detours.opened(site);
        if (!no || page.checking) return "owner";
        await this.detours.leave(site);
        return "refused";
      }
    } else if (no && this.detours.barred(site)) return "refused";
    if (!no) return "direct";
    if (!here) return "away";
    await this.detours.take(site);
    return null;
  }
}

/** Whether a form led to the page. Loading it again would send that form again, and the site may have taken it. */
async function sent(chrome: Cdp, sessionId: string): Promise<boolean> {
  const { currentIndex, entries } = await chrome.call<{ currentIndex: number; entries: { transitionType: string }[] }>("Page.getNavigationHistory", {}, sessionId);
  return entries[currentIndex]?.transitionType === "form_submit";
}
