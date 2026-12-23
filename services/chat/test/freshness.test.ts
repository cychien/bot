// A page that stays open takes a newer build once nobody sees it and nothing in it is half done.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Freshness, entryOf } from "../web/src/freshness";

const page = (entry: string) => `<!doctype html><html><head><script type="module" crossorigin src="${entry}"></script></head></html>`;
const MINUTE = 60_000;

describe("an app that stays open", () => {
  let newest: string;
  let half: boolean;
  let read: number;
  let reloads: number;
  let app: Freshness;

  beforeEach(() => {
    vi.useFakeTimers();
    newest = page("/assets/index-b.js");
    half = false;
    read = 0;
    reloads = 0;
    app = new Freshness({
      running: page("/assets/index-a.js"),
      newest: async () => {
        read++;
        return newest;
      },
      halfDone: () => half,
      reload: () => {
        reloads++;
        app.stop();
      },
    });
  });
  afterEach(() => {
    app.stop();
    vi.useRealTimers();
  });
  const pass = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * MINUTE);

  it("knows the script a page starts with", () => {
    expect(entryOf(page("/assets/index-a.js"))).toBe("/assets/index-a.js");
    expect(entryOf('<script type="module" src="/src/main.tsx"></script>')).toBe(null);
  });

  it("starts anew with a newer build, and only while nobody looks", async () => {
    await pass(20);
    app.seen(false);
    await pass(4);
    app.seen(true);
    await pass(10);
    expect(read).toBe(0);
    app.seen(false);
    await pass(6);
    expect(reloads).toBe(1);
  });

  it("goes on where the build is the same, or could not be read", async () => {
    app.seen(false);
    newest = page("/assets/index-a.js");
    await pass(6);
    newest = "<h1>Down</h1>";
    await pass(5);
    expect([read, reloads]).toEqual([2, 0]);
  });

  it("waits for what the owner began and has not sent", async () => {
    app.seen(false);
    half = true;
    await pass(30);
    expect([read, reloads]).toEqual([0, 0]);
    half = false;
    await pass(1);
    expect(reloads).toBe(1);
  });
});
