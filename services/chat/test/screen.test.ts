import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { newScreenTicket, screen } from "../src/screen";
import { SCREEN_FAILED, SCREEN_IDLE, SCREEN_PAIRED, SCREEN_READY } from "../src/wire";

interface Side {
  status: number;
  ws: WebSocket;
  got: unknown[];
  closed: Promise<{ code: number; reason: string }>;
}

async function opened(): Promise<string> {
  const ticket = newScreenTicket();
  await screen(env, ticket).open({ account: "owner", sprite: "bot-brew" });
  return ticket;
}

async function dial(ticket: string, side: string, { sprite = "bot-brew", account = "owner" } = {}): Promise<Side> {
  const res = await screen(env, ticket).fetch("https://chat/screen", { headers: { upgrade: "websocket", "x-side": side, "x-sprite": sprite, "x-account": account } });
  const got: unknown[] = [];
  const ws = res.webSocket;
  if (!ws) return { status: res.status, ws: null as unknown as WebSocket, got, closed: new Promise(() => {}) };
  ws.binaryType = "arraybuffer";
  ws.accept();
  ws.addEventListener("message", (e) => void got.push(typeof e.data === "string" ? e.data : [...new Uint8Array(e.data as ArrayBuffer)]));
  return { status: res.status, ws, got, closed: new Promise((ok) => ws.addEventListener("close", (e) => ok({ code: e.code, reason: e.reason }))) };
}

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200 && !(await check()); i++) await new Promise((ok) => setTimeout(ok, 5));
  expect(await check()).toBe(true);
}

const kept = (ticket: string) => runInDurableObject(screen(env, ticket), (_, state) => state.getWebSockets("device")[0]!.deserializeAttachment());
const left = (ticket: string) => runInDurableObject(screen(env, ticket), async (_, state) => ({ stored: (await state.storage.list()).size, alarm: await state.storage.getAlarm() }));

describe("a look at a bot's screen", () => {
  it("tells the box once the device is there, and passes everything on as it is", async () => {
    const ticket = await opened();
    expect(ticket).toMatch(/^ts_[A-Za-z0-9_-]{22}$/);
    const box = await dial(ticket, "box");
    expect(box.got).toEqual([]);
    const device = await dial(ticket, "device");
    await until(() => box.got.length === 1);
    box.ws.send(SCREEN_READY);
    box.ws.send(new Uint8Array([82, 70, 66]));
    device.ws.send(new Uint8Array([5, 1]));
    device.ws.send('{"text":"你好"}');
    await until(() => device.got.length === 2 && box.got.length === 3);
    expect(box.got).toEqual([SCREEN_PAIRED, [5, 1], '{"text":"你好"}']);
    expect(device.got).toEqual([SCREEN_READY, [82, 70, 66]]);
    expect((await left(ticket)).alarm).toBeNull();
  });

  it("keeps what a device that came first says of itself, and tells it before the box shows anything", async () => {
    const ticket = await opened();
    const device = await dial(ticket, "device");
    const last = '{"width":500,"height":900,"scale":2,"video":true}';
    device.ws.send('{"width":1024,"height":768,"scale":1,"video":true}');
    device.ws.send('{"text":"too early"}');
    device.ws.send(last);
    await until(async () => (await kept(ticket)) === last);
    const box = await dial(ticket, "box");
    await until(() => box.got.length === 2);
    expect(box.got).toEqual([last, SCREEN_PAIRED]);
  });

  it("lets in only the account's devices and the bot's own machine, one of each", async () => {
    const ticket = await opened();
    expect((await dial(ticket, "device", { account: "someone" })).status).toBe(403);
    expect((await dial(ticket, "box", { sprite: "bot-other" })).status).toBe(403);
    expect((await dial(ticket, "guest")).status).toBe(400);
    expect((await dial(newScreenTicket(), "device")).status).toBe(410);
    expect((await dial(ticket, "device")).status).toBe(101);
    expect((await dial(ticket, "device")).status).toBe(410);
  });

  it.each([
    { leaves: "box" as const, code: 1000, reason: SCREEN_IDLE },
    { leaves: "box" as const, code: SCREEN_FAILED, reason: "Chrome did not start." },
    { leaves: "device" as const, code: 1000, reason: "left" },
  ])("ends for both when the $leaves leaves with $code $reason, and keeps nothing", async ({ leaves, code, reason }) => {
    const ticket = await opened();
    const sides = { device: await dial(ticket, "device"), box: await dial(ticket, "box") };
    sides[leaves].ws.close(code, reason);
    expect(await sides[leaves === "box" ? "device" : "box"].closed).toEqual({ code, reason });
    expect(await left(ticket)).toEqual({ stored: 0, alarm: null });
    expect((await dial(ticket, "device")).status).toBe(410);
  });

  it("gives up on a machine that never came", async () => {
    const ticket = await opened();
    const device = await dial(ticket, "device");
    expect(await runDurableObjectAlarm(screen(env, ticket))).toBe(true);
    expect(await device.closed).toEqual({ code: 4001, reason: "expired" });
    expect((await dial(ticket, "box")).status).toBe(410);
  });
});
