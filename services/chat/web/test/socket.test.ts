import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OFFLINE_AFTER_MS } from "../src/linkStatus";
import { Link, type LinkState } from "../src/socket";

describe("the page's link", () => {
  class Socket {
    static OPEN = 1;
    static all: Socket[] = [];
    readyState = 0;
    sent: string[] = [];
    onopen = () => {};
    onmessage = (_event: { data: string }) => {};
    onclose = async (_event: { code: number }) => {};
    constructor() {
      Socket.all.push(this);
    }
    open() {
      this.readyState = 1;
      this.onopen();
    }
    /** Asked to close, one whose network went away says so only much later. */
    close() {
      this.readyState = 2;
    }
    send(data: string) {
      this.sent.push(data);
    }
    get pings() {
      return this.sent.filter((data) => data === "ping").length;
    }
  }
  const page = Object.assign(new EventTarget(), { hidden: false });
  const last = () => Socket.all.at(-1)!;
  const stop = { t: "stop", bot: "brew", tab: null } as const;
  let states: LinkState[];
  let frames: unknown[];
  let link: Link;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("document", page);
    vi.stubGlobal("location", { href: "https://bucky.example/", protocol: "https:" });
    vi.stubGlobal("WebSocket", Socket);
    [states, frames, Socket.all, page.hidden] = [[], [], [], false];
    link = new Link((frame) => frames.push(frame), (state) => states.push(state), () => ({ seq: 7, account: null }));
    link.start();
    last().open();
    last().onmessage({ data: '{"t":"ready"}' });
    frames.length = 0;
  });

  afterEach(() => {
    link.stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("asks every 15 s whether it still leads anywhere, only while someone looks, and stays while it is answered", () => {
    const only = last();
    for (let i = 1; i <= 4; i++) {
      vi.advanceTimersByTime(15_000);
      expect(only.pings).toBe(i);
      only.onmessage({ data: "pong" });
    }
    page.hidden = true;
    vi.advanceTimersByTime(60_000);
    expect([only.pings, Socket.all.length, frames]).toEqual([4, 1, []]);
    page.hidden = false;
    page.dispatchEvent(new Event("visibilitychange"));
    expect(only.pings).toBe(5);
  });

  it("is given up 5 s after something was sent into it unanswered, though the browser still calls it open, and opened again at once", () => {
    const dead = last();
    expect(link.send(stop)).toBe(true);
    vi.advanceTimersByTime(4_999);
    expect(Socket.all).toEqual([dead]);
    vi.advanceTimersByTime(501);
    expect(Socket.all).toHaveLength(2);
    expect(link.send(stop)).toBe(false);
    last().open();
    last().onmessage({ data: "pong" });
    dead.onmessage({ data: '{"t":"sent"}' });
    void dead.onclose({ code: 1006 });
    vi.advanceTimersByTime(1_000);
    expect([states.at(-1), frames, Socket.all.length]).toEqual(["open", [], 2]);
  });

  it("counts anything it hears as an answer", () => {
    link.send(stop);
    vi.advanceTimersByTime(4_000);
    last().onmessage({ data: '{"t":"gone"}' });
    vi.advanceTimersByTime(4_000);
    expect([frames, Socket.all.length]).toEqual([[{ t: "gone" }], 1]);
  });

  it("drops with the device's network, and opens with it or for what someone does, however long it has been trying", () => {
    window.dispatchEvent(new Event("offline"));
    vi.advanceTimersByTime(OFFLINE_AFTER_MS);
    expect(states.at(-1)).toBe("offline");
    for (let i = 0; i < 8; i++) {
      void last().onclose({ code: 1006 });
      vi.advanceTimersByTime(5_000);
    }
    void last().onclose({ code: 1006 });
    const tries = Socket.all.length;
    expect(link.send(stop)).toBe(false);
    expect(Socket.all.length).toBe(tries + 1);
    void last().onclose({ code: 1006 });
    window.dispatchEvent(new Event("online"));
    expect(Socket.all.length).toBe(tries + 2);
    last().open();
    expect(states.at(-1)).toBe("open");
  });

  it("gives a slow network a minute to bring every chat, and asks nothing of it meanwhile", () => {
    window.dispatchEvent(new Event("offline"));
    vi.advanceTimersByTime(500);
    const slow = last();
    slow.open();
    link.send(stop);
    vi.advanceTimersByTime(59_000);
    expect([slow.pings, last() === slow]).toEqual([0, true]);
    slow.onmessage({ data: '{"t":"snapshot"}' });
    vi.advanceTimersByTime(1_000);
    expect([slow.pings, last() === slow]).toEqual([1, true]);
  });

  it("does not wait for a socket that never opens", () => {
    window.dispatchEvent(new Event("offline"));
    vi.advanceTimersByTime(500);
    expect(Socket.all).toHaveLength(2);
    vi.advanceTimersByTime(12_000);
    expect(Socket.all.length).toBeGreaterThan(2);
  });
});
