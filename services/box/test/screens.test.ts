import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { type AddressInfo, type Server, type Socket, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { type WebSocket as ServerSocket, WebSocketServer } from "ws";
import { SCREEN_FAILED, SCREEN_INSTALLING, SCREEN_PAIRED, SCREEN_READY } from "../../chat/src/wire.ts";
import type { BoxConfig } from "../src/config.ts";
import { Desktop } from "../src/desktop/desktop.ts";
import { IDLE_MS, Screens } from "../src/desktop/screens.ts";
import { ENCODING, setEncodings } from "../src/desktop/rfb.ts";
import { FakeSystem } from "./desktop.ts";

const TICKET = `ts_${"a".repeat(22)}`;
/** The version, no sign-in, and others may watch. */
const GREETING = Buffer.from("RFB 003.008\n\x01\x01");
const POINTER = Buffer.from([5, 0, 0, 10, 0, 10]);
const ASK_FOR_FRAME = Buffer.from([3, 1, 0, 0, 0, 0, 5, 0, 3, 32]);

describe("Screens", () => {
  let home: string;
  let now: number;
  let system: FakeSystem;
  let desktop: Desktop;
  let screens: Screens;
  let relay: WebSocketServer;
  let display: Server;
  let shown: { socket: Socket; got: Buffer[] }[];
  let dialed: { path: string; auth: string | undefined; socket: ServerSocket; got: (Buffer | string)[]; closed: { code: number; reason: string } | null }[];

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "scr-"));
    now = 1_000_000_000;
    system = new FakeSystem(join(home, "tmp"));
    desktop = new Desktop(home, system, () => now);
    dialed = [];
    relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    relay.on("connection", (socket, request) => {
      const d: (typeof dialed)[number] = { path: request.url ?? "", auth: request.headers.authorization, socket, got: [], closed: null };
      socket.on("message", (data, binary) => d.got.push(binary ? (data as Buffer) : data.toString()));
      socket.on("close", (code, reason) => (d.closed = { code, reason: reason.toString() }));
      dialed.push(d);
    });
    await new Promise((ok) => relay.once("listening", ok));
    shown = [];
    mkdirSync(dirname(desktop.socket), { recursive: true });
    display = createServer((socket) => {
      const s = { socket, got: [] as Buffer[] };
      socket.on("data", (bytes) => s.got.push(bytes as Buffer));
      socket.on("error", () => {});
      socket.write("RFB 003.008\n");
      shown.push(s);
    });
    // The display makes its socket anew when it starts.
    const launch = system.launch.bind(system);
    system.launch = (program, args, options) => {
      if (program === "Xvnc") display.listen(desktop.socket);
      launch(program, args, options);
    };
    const config = { desk: new URL(`ws://127.0.0.1:${(relay.address() as AddressInfo).port}/v1/box/connect`), botToken: "bot-token-1" } as BoxConfig;
    screens = new Screens(config, desktop, undefined, () => now);
  });

  afterEach(async () => {
    screens.close();
    for (const { socket } of dialed) socket.terminate();
    for (const { socket } of shown) socket.destroy();
    await Promise.all([new Promise((ok) => relay.close(ok)), new Promise((ok) => display.close(ok))]);
    rmSync(home, { recursive: true, force: true });
  });

  async function until(check: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 400 && !check(); i++) await new Promise((ok) => setTimeout(ok, 5));
    assert.ok(check(), `waited for ${what}`);
  }

  async function open(before: (socket: ServerSocket) => void = () => {}) {
    screens.open(TICKET);
    await until(() => dialed.length === 1, "the box on the ticket");
    before(dialed[0]!.socket);
    dialed[0]!.socket.send(SCREEN_PAIRED);
    await until(() => dialed[0]!.got.some((g) => typeof g !== "string"), "the display's greeting");
    dialed[0]!.socket.send(GREETING);
    await until(() => reached(shown[0]!).length === 0 && Buffer.concat(shown[0]!.got).equals(GREETING), "the device's greeting");
    return { device: dialed[0]!, vnc: shown[0]! };
  }

  /** What came after the greeting. */
  const reached = (vnc: { got: Buffer[] }) => Buffer.concat(vnc.got).subarray(GREETING.length);

  test("dials the ticket, waits for the device, and carries VNC both ways", async () => {
    screens.open(TICKET);
    screens.open(TICKET);
    await until(() => dialed.length === 1, "the box on the ticket");
    assert.equal(dialed[0]!.path, `/v1/box/screen/${TICKET}`);
    assert.equal(dialed[0]!.auth, "Bearer bot-token-1");
    assert.equal(screens.busy(), true);
    assert.equal(shown.length, 0);
    dialed[0]!.socket.send(SCREEN_PAIRED);
    await until(() => dialed[0]!.got.length === 2, "the display's greeting");
    assert.deepEqual(dialed[0]!.got.map(String), [SCREEN_READY, "RFB 003.008\n"]);
    dialed[0]!.socket.send(GREETING);
    dialed[0]!.socket.send(POINTER);
    await until(() => reached(shown[0]!).equals(POINTER), "the pointer on the display");
    dialed[0]!.socket.close(1000, "left");
    await until(() => !screens.busy(), "the view to end");
    assert.equal(dialed.length, 1);
  });

  test("says when the machine has to be set up first", async () => {
    system.installedAt = null;
    let installed = () => {};
    const run = system.run.bind(system);
    system.run = async (program, args) => {
      if (program === "sh") await new Promise<void>((ok) => (installed = ok));
      return run(program, args);
    };
    screens.open(TICKET);
    await until(() => dialed.length === 1, "the box on the ticket");
    dialed[0]!.socket.send(SCREEN_PAIRED);
    await until(() => dialed[0]!.got.length === 1, "word of the setup");
    assert.deepEqual(dialed[0]!.got, [SCREEN_INSTALLING]);
    installed();
    await until(() => dialed[0]!.got.includes(SCREEN_READY), "the display");
  });

  test("keeps the order of keys around text that takes a moment to type", async () => {
    const { device, vnc } = await open();
    let typed = () => {};
    system.typing = new Promise((ok) => (typed = ok));
    const key = (n: number) => Buffer.from([4, 1, 0, 0, 0, 0, 0, n]);
    device.socket.send(key(1));
    device.socket.send(JSON.stringify({ text: "你好" }));
    device.socket.send(key(2));
    await until(() => system.did.some(([p]) => p === "xdotool"), "the text");
    await new Promise((ok) => setTimeout(ok, 30));
    assert.deepEqual(reached(vnc), key(1));
    typed();
    await until(() => reached(vnc).length === 16, "the second key");
    assert.deepEqual(reached(vnc), Buffer.concat([key(1), key(2)]));
  });

  test("shows the screen at the device's size from the first frame, and restores it after the last view", async () => {
    const modes = () => system.did.filter(([p, ...args]) => p === "xrandr" && args.includes("--mode")).map((d) => d.at(-1));
    const { device } = await open((socket) => socket.send(JSON.stringify({ width: 500, height: 900 })));
    assert.deepEqual(modes(), ["500x900"]);
    device.socket.close(1000, "left");
    await until(() => modes().length === 2, "the size to be restored");
    assert.deepEqual(modes(), ["500x900", "1280x800"]);
  });

  for (const video of [true, false]) {
    test(`sends ${video ? "video to a device that shows it" : "no video to one that does not"}, though it said so before the display was there`, async () => {
      let granted = 0;
      system.encoder = { next: () => granted++, held() {}, limit() {}, end() {} };
      const { device, vnc } = await open((socket) => socket.send(JSON.stringify({ width: 1280, height: 800, scale: 1, video })));
      device.socket.send(setEncodings([ENCODING.h264, ENCODING.fence]));
      await until(() => reached(vnc).length > 0, "the encodings");
      assert.equal(granted, video ? 1 : 0);
    });
  }

  test("ends a view nobody touches, though it keeps asking for frames, but not while the bot works", async () => {
    const { device, vnc } = await open();
    now += IDLE_MS;
    screens.look(true);
    now += IDLE_MS - 1;
    device.socket.send(ASK_FOR_FRAME);
    await until(() => reached(vnc).equals(ASK_FOR_FRAME), "the frame request");
    screens.look(false);
    device.socket.send(POINTER);
    await until(() => reached(vnc).length === ASK_FOR_FRAME.length + POINTER.length, "the pointer");
    now += IDLE_MS - 1;
    screens.look(false);
    assert.equal(screens.busy(), true);
    now += 1;
    screens.look(false);
    await until(() => device.closed !== null, "the end of the view");
    assert.deepEqual(device.closed, { code: 1000, reason: "idle" });
  });

  test("tells the device why there is no screen", async () => {
    system.fails = (args) => args.includes("nft");
    screens.open(TICKET);
    await until(() => dialed.length === 1, "the box on the ticket");
    dialed[0]!.socket.send(SCREEN_PAIRED);
    await until(() => dialed[0]!.closed !== null, "the end of the view");
    assert.deepEqual(dialed[0]!.closed, { code: SCREEN_FAILED, reason: "nft failed" });
  });

  test("ends the view when the display does", async () => {
    const { device, vnc } = await open();
    vnc.socket.destroy();
    await until(() => device.closed !== null, "the end of the view");
    assert.deepEqual(device.closed, { code: 1000, reason: "ended" });
  });
});
