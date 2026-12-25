import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MINUTE = 60_000;

/** A page as `here.ts` meets it: what is in front of someone, and what they do. */
async function page() {
  const heard = new Map<string, Set<(event: unknown) => void>>();
  const listen = {
    addEventListener: (type: string, listener: (event: unknown) => void) => void heard.set(type, (heard.get(type) ?? new Set()).add(listener)),
    removeEventListener: (type: string, listener: (event: unknown) => void) => void heard.get(type)?.delete(listener),
  };
  const document = { ...listen, visibilityState: "visible", hasFocus: () => state.focused };
  const state = { focused: true };
  vi.stubGlobal("window", listen);
  vi.stubGlobal("document", document);
  vi.resetModules();
  const { isHere, watchHere } = await import("../src/here");
  const said: boolean[] = [];
  const stop = watchHere(() => said.push(isHere()));
  const event = (type: string, detail: object = {}) => heard.get(type)?.forEach((listener) => listener(detail));
  return { isHere, said, stop, event, state, listeners: () => [...heard.values()].reduce((n, set) => n + set.size, 0) };
}

describe("whether the owner uses the page", () => {
  beforeEach(() => void vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("holds until they touched nothing for a minute, and again from their next touch", async () => {
    const { isHere, said, event } = await page();
    vi.advanceTimersByTime(MINUTE - 1);
    event("keydown");
    vi.advanceTimersByTime(MINUTE - 1);
    expect([isHere(), said]).toEqual([true, []]);
    vi.advanceTimersByTime(1);
    expect([isHere(), said]).toEqual([false, [false]]);
    event("pointerdown");
    expect(said).toEqual([false, true]);
    vi.advanceTimersByTime(MINUTE);
    expect(said).toEqual([false, true, false]);
  });

  it("is not taken from a pointer that lies still while the page moves under it", async () => {
    const { isHere, event } = await page();
    event("pointermove", { screenX: 10, screenY: 20 });
    vi.advanceTimersByTime(MINUTE);
    event("pointermove", { screenX: 10, screenY: 20 });
    expect(isHere()).toBe(false);
    event("pointermove", { screenX: 11, screenY: 20 });
    expect(isHere()).toBe(true);
  });

  it("ends as they turn to another window, and starts as they come back", async () => {
    const { said, event, state } = await page();
    state.focused = false;
    event("blur");
    event("pointermove", { screenX: 1, screenY: 1 });
    expect(said.at(-1)).toBe(false);
    vi.advanceTimersByTime(10 * MINUTE);
    state.focused = true;
    event("focus");
    expect(said.at(-1)).toBe(true);
  });

  it("does not outlast a computer's sleep, whose timers stood still", async () => {
    const { isHere } = await page();
    vi.setSystemTime(Date.now() + 10 * MINUTE);
    expect(isHere()).toBe(false);
  });

  it("listens to nothing once nobody asks", async () => {
    const { stop, listeners } = await page();
    stop();
    expect(listeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
