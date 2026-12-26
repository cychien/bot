import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** As much of a browser tab as the pages use: its history, and where that leads. */
function openTab(path: string, state: unknown = null) {
  const entries = [{ path, state }];
  let at = 0;
  const url = () => new URL(entries[at]!.path, "https://app.example.com");
  const window = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: false }) });
  const go = (by: number) => {
    at += by;
    window.dispatchEvent(Object.assign(new Event("popstate"), { state: entries[at]!.state }));
  };
  vi.stubGlobal("window", window);
  vi.stubGlobal("location", { get pathname() { return url().pathname; }, get search() { return url().search; } });
  vi.stubGlobal("history", {
    get state() { return entries[at]!.state; },
    pushState: (state: unknown, _: string, path: string) => entries.splice(++at, Infinity, { path, state }),
    replaceState: (state: unknown, _: string, path: string) => { entries[at] = { path, state }; },
    go,
  });
  return { path: () => entries[at]!.path, back: () => go(-1), forward: () => go(1) };
}

describe("a phone's pages", () => {
  beforeEach(() => { vi.resetModules(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("know how many of the app's own pages Back can return to", async () => {
    const tab = openTab("/");
    const { onReturn, pagesBeneath, visit } = await import("../src/pages");
    const read = vi.fn();
    const stop = onReturn(read);
    expect(pagesBeneath()).toBe(0);
    visit("/bots/brew");
    visit("/bots/brew/info");
    expect(pagesBeneath()).toBe(2);
    visit("/bots/brew/info?section=memory", true);
    expect(pagesBeneath()).toBe(2);
    tab.back();
    expect([tab.path(), pagesBeneath()]).toEqual(["/bots/brew", 1]);
    tab.forward();
    expect([tab.path(), pagesBeneath()]).toEqual(["/bots/brew/info?section=memory", 2]);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
    tab.back();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("are all left at once for the list, however deep they are", async () => {
    const tab = openTab("/inbox");
    const { leaveFor, onReturn, pagesBeneath, visit } = await import("../src/pages");
    const read = vi.fn();
    onReturn(read);
    visit("/bots/brew");
    visit("/bots/brew/info");
    visit("/bots/brew/tabs/2");
    leaveFor("/", read);
    expect([tab.path(), pagesBeneath()]).toEqual(["/", 0]);
    expect(read).toHaveBeenCalledTimes(1);
    tab.forward();
    expect([tab.path(), pagesBeneath()]).toEqual(["/bots/brew", 1]);
    tab.back();
    expect(tab.path()).toBe("/");
  });

  it("are left for the list from the first page too", async () => {
    const tab = openTab("/bots/brew");
    const { leaveFor, pagesBeneath } = await import("../src/pages");
    const read = vi.fn();
    leaveFor("/", read);
    expect([tab.path(), pagesBeneath()]).toEqual(["/", 0]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("still know it once the app is loaded again", async () => {
    openTab("/bots/brew/info", { depth: 2 });
    const { pagesBeneath } = await import("../src/pages");
    expect(pagesBeneath()).toBe(2);
  });

  it("lead back into the app from one that a link opened it on", async () => {
    const tab = openTab("/bots/brew?message=4");
    const { layBeneath, onReturn, pagesBeneath } = await import("../src/pages");
    onReturn(() => {});
    layBeneath("/");
    expect([tab.path(), pagesBeneath()]).toEqual(["/bots/brew?message=4", 1]);
    tab.back();
    expect([tab.path(), pagesBeneath()]).toEqual(["/", 0]);
  });
});
