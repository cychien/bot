import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCREEN_FAILED, SCREEN_IDLE, SCREEN_INSTALLING, SCREEN_READY, screenWaits } from "../src/wire";
import { ScreenLink, type ScreenState } from "../web/src/screenLink";

class FakeSocket extends EventTarget {
  readyState: number = WebSocket.CONNECTING;
  sent: string[] = [];
  left: { code?: number; reason?: string } | null = null;
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.readyState = WebSocket.CLOSING;
    this.left = { code, reason };
  }
  opens() {
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }
  async says(data: string) {
    this.dispatchEvent(new MessageEvent("message", { data }));
    await vi.advanceTimersByTimeAsync(0);
  }
  ends(code: number, reason = "") {
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  }
}

describe("a look at the bot's screen", () => {
  let sockets: FakeSocket[];
  let states: string[];
  let waits: (string | null)[];
  let tickets: (() => Promise<{ ticket: string } | { why: string }>)[];
  let link: ScreenLink;
  let draw: () => Promise<void>;
  let decodes: boolean;

  beforeEach(() => {
    draw = async () => {};
    decodes = false;
    vi.useFakeTimers();
    sockets = [];
    states = [];
    waits = [];
    tickets = [];
    link = new ScreenLink({
      open: () => (tickets.shift() ?? (async () => ({ ticket: `ts_${sockets.length}` })))(),
      dial: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
      decodes: () => decodes,
      draw: () => draw(),
      report: (state: ScreenState) => void states.push(state.at === "failed" ? `failed: ${state.why}` : state.at),
      waits: (site) => void waits.push(site),
    });
  });
  afterEach(() => void vi.useRealTimers());

  const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  async function live() {
    link.start();
    await settle();
    const socket = sockets.at(-1)!;
    socket.opens();
    await socket.says(SCREEN_READY);
    return socket;
  }

  it("says which site waits for the owner's computer, and forgets it with the look", async () => {
    const socket = await live();
    await socket.says(screenWaits("reddit.com"));
    await socket.says(screenWaits(null));
    await socket.says(screenWaits("medium.com"));
    expect(waits).toEqual([null, "reddit.com", null, "medium.com"]);
    link.restart();
    expect(waits.at(-1)).toBe(null);
  });

  it("says how far the machine is, and tells it the size that fits before it shows anything", async () => {
    link.fit({ width: 500, height: 900, scale: 2 });
    link.start();
    await settle();
    sockets[0]!.opens();
    await sockets[0]!.says(SCREEN_INSTALLING);
    await sockets[0]!.says(SCREEN_READY);
    expect(states).toEqual(["opening", "installing", "live"]);
    link.fit({ width: 500, height: 900, scale: 2 });
    link.fit({ width: 1280, height: 800, scale: 1 });
    link.type("你好");
    expect(sockets[0]!.sent).toEqual(['{"width":500,"height":900,"scale":2,"video":false}', '{"width":1280,"height":800,"scale":1,"video":false}', '{"text":"你好"}']);
  });

  it("asks for video where the browser shows it, and starts over where it cannot go on", async () => {
    decodes = true;
    link.fit({ width: 1280, height: 800, scale: 1 });
    const socket = await live();
    expect(socket.sent).toEqual(['{"width":1280,"height":800,"scale":1,"video":true}']);
    decodes = false;
    link.restart();
    await settle();
    sockets.at(-1)!.opens();
    expect([sockets.length, sockets.at(-1)!.sent]).toEqual([2, ['{"width":1280,"height":800,"scale":1,"video":false}']]);
    link.stop();
    link.restart();
    await settle();
    expect(sockets).toHaveLength(2);
  });

  it("opens a dropped look again, a few times, and then leaves it to the owner", async () => {
    await live();
    for (let i = 0; i < 4; i++) {
      sockets.at(-1)!.ends(1006);
      await settle(5_000);
    }
    expect(sockets).toHaveLength(4);
    expect(states.at(-1)).toBe("failed: The connection to the screen was lost.");
    expect(link.going).toBe(false);
    await live();
    expect(states.at(-1)).toBe("live");
  });

  it("counts a look that held as a fresh start", async () => {
    let socket = await live();
    for (let i = 0; i < 6; i++) {
      await settle(30_000);
      socket.ends(4001, "lost");
      await settle(500);
      socket = sockets.at(-1)!;
      socket.opens();
      await socket.says(SCREEN_READY);
    }
    expect(states.at(-1)).toBe("live");
  });

  it("stays closed when nobody used it or the machine has no screen, and says so", async () => {
    (await live()).ends(1000, SCREEN_IDLE);
    await settle(60_000);
    expect(states.at(-1)).toBe("paused");
    (await live()).ends(SCREEN_FAILED, "Chrome did not start.");
    await settle(60_000);
    expect(states.at(-1)).toBe("failed: Chrome did not start.");
    tickets.push(async () => ({ why: "The plan's compute hours are used up." }));
    link.start();
    await settle(60_000);
    expect(states.at(-1)).toBe("failed: The plan's compute hours are used up.");
    expect(sockets).toHaveLength(2);
  });

  it("tries again when the request itself does not get through", async () => {
    tickets.push(async () => Promise.reject(new TypeError("Failed to fetch")));
    link.start();
    await settle();
    expect(sockets).toHaveLength(0);
    await settle(500);
    expect(sockets).toHaveLength(1);
  });

  it("lets the machine go at once when the owner leaves, even before the look opened", async () => {
    const socket = await live();
    link.stop();
    expect(socket.left).toEqual({ code: 1000, reason: "left" });
    socket.ends(1000, "left");
    await settle(10_000);
    expect(sockets).toHaveLength(1);

    let give = (_: { ticket: string }) => {};
    tickets.push(() => new Promise((ok) => (give = ok)));
    link.start();
    await settle();
    link.stop();
    give({ ticket: "ts_late" });
    await settle();
    sockets[1]!.opens();
    expect(sockets[1]!.left).toEqual({ code: 1000, reason: "left" });
    expect(states.at(-1)).toBe("opening");
  });

  it("says so when this browser cannot draw it, and lets the machine go", async () => {
    draw = async () => {
      throw new Error("no canvas");
    };
    const socket = await live();
    expect(states).toEqual(["opening", "failed: This browser could not draw the screen."]);
    expect(socket.left?.reason).toBe("left");
    socket.ends(1000, "left");
    await settle(10_000);
    expect(sockets).toHaveLength(1);
  });

  it("asks for nothing when it is left right away", async () => {
    link.start();
    link.stop();
    await settle(1_000);
    expect(sockets).toHaveLength(0);
  });
});
