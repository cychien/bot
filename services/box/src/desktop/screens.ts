// The owner's views of this computer's screen (desktop.ts). The Desk opens a Screen for each (services/chat/src/screen.ts)
// and names its ticket; the box dials it and carries VNC between it and the display. One look, one ticket: whoever comes
// back gets a new one, since VNC starts over with every connection.
//
// A view keeps the machine awake, which the owner pays for. So one that nobody touches ends, unless the bot is at work,
// which keeps the machine awake anyway.
import { type Socket, connect } from "node:net";
import { SCREEN_FAILED, SCREEN_IDLE, SCREEN_INSTALLING, SCREEN_PAIRED, SCREEN_READY, SCREEN_SIZE, SCREEN_VIDEO, type ScreenSize, screenSize, screenText } from "../../../chat/src/wire.ts";
import type { BoxConfig } from "../config.ts";
import { type Dial, dialWebSocket } from "../terminal.ts";
import type { Desktop } from "./desktop.ts";
import { Video } from "./video.ts";

export const IDLE_MS = 3 * 60_000;
/** What waits to be sent before the display is asked to wait too. */
const HELD_BYTES = 1 << 20;
const DRAIN_MS = 20;

interface View {
  socket: WebSocket;
  vnc: Socket | null;
  video: Video | null;
  touchedAt: number;
  /** What fits the device, once it said. */
  size: ScreenSize | null;
  /** It said that it decodes H.264. */
  decodes: boolean;
  /** What the device sent is taken in its order, though some of it takes a moment. */
  taken: Promise<void>;
}

export class Screens {
  private readonly views = new Map<string, View>();
  private readonly config: Pick<BoxConfig, "desk" | "botToken">;
  private readonly desktop: Desktop;
  private readonly dial: Dial;
  private readonly now: () => number;

  constructor(config: Pick<BoxConfig, "desk" | "botToken">, desktop: Desktop, dial: Dial = dialWebSocket, now: () => number = Date.now) {
    this.config = config;
    this.desktop = desktop;
    this.dial = dial;
    this.now = now;
  }

  open(ticket: string): void {
    if (this.views.has(ticket)) return;
    const socket = this.dial(new URL(`/v1/box/screen/${ticket}`, this.config.desk).href, { Authorization: `Bearer ${this.config.botToken}` });
    socket.binaryType = "arraybuffer";
    const view: View = { socket, vnc: null, video: null, touchedAt: this.now(), size: null, decodes: false, taken: Promise.resolve() };
    this.views.set(ticket, view);
    // The display gets going while the device is still on its way.
    void this.desktop.welcome().catch(() => {});
    socket.onmessage = (event) => {
      const data = event.data as string | ArrayBuffer;
      if (data === SCREEN_PAIRED) void this.show(view);
      else view.taken = view.taken.then(() => this.take(view, data)).catch((error) => console.error("box: screen:", error));
    };
    socket.onclose = () => {
      this.views.delete(ticket);
      view.video?.end();
      view.vnc?.destroy();
      if (this.views.size > 0) return;
      this.desktop.left();
      if (view.vnc) void this.desktop.resize(SCREEN_SIZE).catch((error) => console.error("box: screen size:", error));
    };
    socket.onerror = () => {};
  }

  private async show(view: View): Promise<void> {
    const { socket } = view;
    try {
      if (!this.desktop.installed()) socket.send(SCREEN_INSTALLING);
      await this.desktop.welcome();
      if (view.size) await this.desktop.resize(view.size);
    } catch (error) {
      return socket.close(SCREEN_FAILED, (error as Error).message.slice(0, 100));
    }
    if (socket.readyState !== WebSocket.OPEN) return;
    view.touchedAt = this.now();
    const vnc = connect(this.desktop.socket);
    const video = new Video({
      toDevice: (bytes) => socket.readyState === WebSocket.OPEN && socket.send(bytes),
      toDisplay: (bytes) => vnc.write(bytes),
      touched: () => (view.touchedAt = this.now()),
      decodes: () => view.decodes,
      encode: (on) => this.desktop.encode(on),
      now: this.now,
    });
    view.vnc = vnc;
    view.video = video;
    vnc.once("connect", () => socket.send(SCREEN_READY));
    vnc.on("data", (bytes: Buffer) => {
      video.fromDisplay(bytes);
      if (socket.bufferedAmount > HELD_BYTES) wait(vnc, socket);
    });
    vnc.on("error", () => {});
    vnc.once("close", () => socket.readyState === WebSocket.OPEN && socket.close(1000, "ended"));
  }

  private async take(view: View, data: string | ArrayBuffer): Promise<void> {
    if (typeof data !== "string") return view.video?.fromDevice(Buffer.from(data));
    if (data === SCREEN_VIDEO) view.decodes = true;
    const size = screenSize(data);
    if (size) view.size = size;
    if (!view.vnc) return;
    if (size) return this.desktop.resize(size);
    const text = screenText(data);
    if (text === null) return;
    view.touchedAt = this.now();
    await this.desktop.type(text);
  }

  /** Ends the views that nobody touched for a while. */
  look(working: boolean): void {
    for (const view of this.views.values()) {
      if (working) view.touchedAt = this.now();
      else if (view.vnc && this.now() - view.touchedAt >= IDLE_MS) view.socket.close(1000, SCREEN_IDLE);
    }
  }

  busy(): boolean {
    return this.views.size > 0;
  }

  close(): void {
    for (const { socket } of this.views.values()) socket.close(1000, "ended");
  }
}

function wait(vnc: Socket, socket: WebSocket): void {
  vnc.pause();
  const timer = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN && socket.bufferedAmount > HELD_BYTES / 2) return;
    clearInterval(timer);
    vnc.resume();
  }, DRAIN_MS);
}
