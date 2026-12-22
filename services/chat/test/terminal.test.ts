import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { newTicket, TERMINAL_IDLE_MS, TICKET_TTL_MS, terminal, type TicketClaims } from "../src/terminal";
import { TERMINAL_READY, TERMINAL_REDIAL_MS, TERMINAL_REDRAW } from "../src/wire";

const CLAIMS = (ticket: string): TicketClaims => ({ ticket, bot: "brew", sprite: "bot-brew", session: "s1", writerEpoch: 3 });

interface Dialed {
  status: number;
  ws: WebSocket | null;
  got: (string | ArrayBuffer | Blob)[];
  closed: Promise<{ code: number; reason: string }>;
}

async function dial(ticket: string, side: string, sprite = "bot-brew", account = "owner"): Promise<Dialed> {
  const res = await terminal(env, ticket).fetch("https://chat/terminal", {
    headers: { upgrade: "websocket", "x-side": side, "x-sprite": sprite, "x-account": account },
  });
  const got: (string | ArrayBuffer | Blob)[] = [];
  if (res.status !== 101 || !res.webSocket) return { status: res.status, ws: null, got, closed: new Promise(() => {}) };
  const ws = res.webSocket;
  ws.accept();
  ws.addEventListener("message", (e) => void got.push(e.data as string | ArrayBuffer | Blob));
  const closed = new Promise<{ code: number; reason: string }>((ok) => ws.addEventListener("close", (e) => ok({ code: e.code, reason: e.reason })));
  return { status: 101, ws, got, closed };
}

async function text(frame: string | ArrayBuffer | Blob): Promise<string> {
  if (typeof frame === "string") throw new Error(`a text frame where bytes belong: ${frame}`);
  return new TextDecoder().decode(frame instanceof Blob ? await frame.arrayBuffer() : frame);
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((ok) => setTimeout(ok, 5));
  expect(check()).toBe(true);
}

async function alarmOf(ticket: string): Promise<number> {
  return (await runInDurableObject(terminal(env, ticket), (_, state) => state.storage.getAlarm())) ?? 0;
}

/** The alarm once the terminal moved it before `than`: a side's close reaches the terminal a moment after it is sent. */
async function alarmSoonerThan(ticket: string, than: number): Promise<number> {
  for (let i = 0; i < 200; i++) {
    const at = await alarmOf(ticket);
    if (at > 0 && at < than) return at;
    await new Promise((ok) => setTimeout(ok, 5));
  }
  throw new Error("the terminal never moved its alarm");
}

async function opened(): Promise<string> {
  const ticket = newTicket();
  await terminal(env, ticket).open(CLAIMS(ticket));
  return ticket;
}

describe("a terminal ticket", () => {
  it("is tt_ and 22 characters a URL carries as is", () => {
    const ticket = newTicket();
    expect(ticket).toMatch(/^tt_[A-Za-z0-9_-]{22}$/);
    expect(newTicket()).not.toBe(ticket);
  });

  it("pairs the device with its bot's box and relays bytes and the size between them", async () => {
    const ticket = await opened();
    const device = await dial(ticket, "device");
    device.ws!.send(JSON.stringify({ cols: 120, rows: 40 }));
    const box = await dial(ticket, "box");
    expect([device.status, box.status]).toEqual([101, 101]);
    await until(() => box.got.length === 1);
    expect(box.got[0]).toBe('{"cols":120,"rows":40}');

    device.ws!.send(new TextEncoder().encode("ls\r"));
    box.ws!.send(new TextEncoder().encode("\x1b[2Jtotal 0\r\n"));
    await until(() => box.got.length === 2 && device.got.length === 2);
    expect(await text(box.got[1]!)).toBe("ls\r");
    expect(device.got[0]).toBe(TERMINAL_READY);
    expect(await text(device.got[1]!)).toBe("\x1b[2Jtotal 0\r\n");
    expect(await terminal(env, ticket).state()).toEqual({ claims: CLAIMS(ticket), ended: null, paired: true });
  });

  it("signals readiness only when both sides join and gives a late device the initial screen", async () => {
    const ticket = await opened();
    const box = await dial(ticket, "box");
    const screen = new TextEncoder().encode("\x1b[2JOpening native prompt");
    box.ws!.send(screen);
    await runInDurableObject(terminal(env, ticket), () => {});
    expect((await terminal(env, ticket).state())?.paired).toBe(false);
    const device = await dial(ticket, "device");
    await until(() => device.got.length === 2);
    expect(device.got[0]).toBe(TERMINAL_READY);
    expect(await text(device.got[1]!)).toBe("\x1b[2JOpening native prompt");
  });

  it("asks the box to redraw for each device that joins it, and not for a box that joins a device", async () => {
    const ticket = await opened();
    const first = await dial(ticket, "device");
    const box = await dial(ticket, "box");
    const second = await dial(ticket, "device");
    await first.closed;
    await until(() => box.got.length === 1);
    expect(box.got).toEqual([TERMINAL_REDRAW]);
    second.ws!.send(new TextEncoder().encode("q"));
    await until(() => box.got.length === 2);
    expect(await text(box.got[1]!)).toBe("q");
  });

  it("refuses a box of another bot, a side it does not know, and a ticket it never opened", async () => {
    const ticket = await opened();
    expect((await dial(ticket, "box", "bot-other")).status).toBe(403);
    expect((await dial(ticket, "keyboard")).status).toBe(400);
    expect((await dial(newTicket(), "device")).status).toBe(410);
  });

  it("lets a second socket of one side replace the first, and ends for good when the box closes on purpose", async () => {
    const ticket = await opened();
    const first = await dial(ticket, "device");
    const box = await dial(ticket, "box");
    const second = await dial(ticket, "device");
    expect(await first.closed).toEqual({ code: 1000, reason: "replaced" });
    second.ws!.send("{\"cols\":80,\"rows\":24}");
    await until(() => box.got.includes('{"cols":80,"rows":24}'));
    expect((await terminal(env, ticket).state())!.ended).toBe(null);

    box.ws!.close(1000, "pty ended");
    expect(await second.closed).toEqual({ code: 1000, reason: "closed" });
    expect((await terminal(env, ticket).state())!.ended).toBe("closed");
    expect((await dial(ticket, "box")).status).toBe(410);
  });

  it("waits for a side that dropped to dial again, and ends once it stays away past its time", async () => {
    const ticket = await opened();
    const device = await dial(ticket, "device");
    const box = await dial(ticket, "box");
    const dropped = Date.now();
    device.ws!.close(1001, "going away");
    const redialBy = await alarmSoonerThan(ticket, dropped + TERMINAL_REDIAL_MS + 5_000);
    expect(redialBy - dropped).toBeGreaterThanOrEqual(TERMINAL_REDIAL_MS);
    expect((await terminal(env, ticket).state())!.ended).toBe(null);

    const back = await dial(ticket, "device");
    back.ws!.send(new TextEncoder().encode("ls\r"));
    await until(() => box.got.length === 2);
    expect(box.got[0]).toBe(TERMINAL_REDRAW);
    expect(await text(box.got[1]!)).toBe("ls\r");
    expect((await alarmOf(ticket)) - dropped).toBeGreaterThanOrEqual(TERMINAL_IDLE_MS);

    box.ws!.close(4000, "link lost");
    await alarmSoonerThan(ticket, dropped + TERMINAL_IDLE_MS);
    expect((await terminal(env, ticket).state())!.ended).toBe(null);
    await runDurableObjectAlarm(terminal(env, ticket));
    expect(await back.closed).toEqual({ code: 1000, reason: "expired" });
    expect((await terminal(env, ticket).state())!.ended).toBe("expired");
  });

  it("expires a ticket nobody paired within its time, and ends a pair quiet for the idle time", async () => {
    const lone = await opened();
    const device = await dial(lone, "device");
    const at = await runInDurableObject(terminal(env, lone), (_, state) => state.storage.getAlarm());
    expect(typeof at).toBe("number");
    await runDurableObjectAlarm(terminal(env, lone));
    expect(await device.closed).toEqual({ code: 1000, reason: "expired" });
    expect((await terminal(env, lone).state())!.ended).toBe("expired");

    const ticket = await opened();
    const before = Date.now();
    await dial(ticket, "device");
    const box = await dial(ticket, "box");
    const idleAt = await runInDurableObject(terminal(env, ticket), (_, state) => state.storage.getAlarm());
    expect(idleAt! - before).toBeGreaterThanOrEqual(TERMINAL_IDLE_MS);
    expect(idleAt! - before).toBeLessThan(TERMINAL_IDLE_MS + 5_000);
    await runDurableObjectAlarm(terminal(env, ticket));
    expect(await box.closed).toEqual({ code: 1000, reason: "idle" });
  });

  it("keeps its first claims when opened again, and sets the unpaired alarm a ticket's time ahead", async () => {
    const ticket = newTicket();
    const now = 1_800_000_000_000;
    await terminal(env, ticket).open(CLAIMS(ticket), now);
    await terminal(env, ticket).open({ ...CLAIMS(ticket), sprite: "bot-other" }, now + 1);
    expect((await terminal(env, ticket).state())!.claims.sprite).toBe("bot-brew");
    expect(await runInDurableObject(terminal(env, ticket), (_, state) => state.storage.getAlarm())).toBe(now + TICKET_TTL_MS);
  });
});
