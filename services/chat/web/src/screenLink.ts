import { SCREEN_FAILED, SCREEN_IDLE, SCREEN_INSTALLING, SCREEN_READY, type ScreenDevice, type ScreenSize, screenWaiting } from "../../src/wire";

export type ScreenState = { at: "opening" | "installing" | "live" | "paused" } | { at: "failed"; why: string };

/** Waits before a dropped look is opened again. After the last one the owner decides, since each may wake the machine. */
const AGAIN_MS = [500, 2_000, 5_000];
/** A look that held this long was no failed try. */
const HELD_MS = 30_000;
const LOST = "The connection to the screen was lost.";
const UNDRAWN = "This browser could not draw the screen.";

interface Means {
  /** Has the machine woken and a look opened, or learns why there is none. Rejects when the request got no answer. */
  open: () => Promise<{ ticket: string } | { why: string }>;
  dial: (ticket: string) => WebSocket;
  /** Whether this browser can show the screen as video. */
  decodes: () => boolean;
  /** Draws what comes over the socket from now on, and resolves once it does. */
  draw: (socket: WebSocket) => Promise<void>;
  report: (state: ScreenState) => void;
  /** Which site a page on the screen waits for the owner's computer to open, if one does. */
  waits: (site: string | null) => void;
}

/** The owner's look at a bot's screen, opened again when it drops. */
export class ScreenLink {
  private look = 0;
  /** It shows the screen or is on its way to. */
  going = false;
  private socket: WebSocket | null = null;
  private again: ReturnType<typeof setTimeout> | null = null;
  private tries = 0;
  private size: ScreenSize | null = null;

  constructor(private readonly means: Means) {}

  start(): void {
    this.stop();
    this.tries = 0;
    this.going = true;
    this.connect(0);
  }

  stop(): void {
    this.look++;
    this.going = false;
    if (this.again) clearTimeout(this.again);
    this.socket?.close(1000, "left");
    this.socket = null;
  }

  /** The size the machine's screen should have. */
  fit(size: ScreenSize): void {
    if (JSON.stringify(size) === JSON.stringify(this.size)) return;
    this.size = size;
    this.tell();
  }

  private tell(): void {
    if (this.size === null || this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify({ ...this.size, video: this.means.decodes() } satisfies ScreenDevice));
  }

  /** Opens the screen anew, for a browser that could not go on with what it was sent. */
  restart(): void {
    if (this.going) this.start();
  }

  type(text: string): void {
    this.socket?.send(JSON.stringify({ text }));
  }

  private connect(after: number): void {
    const look = ++this.look;
    this.means.report({ at: "opening" });
    this.means.waits(null);
    this.again = setTimeout(() => void this.open(look), after);
  }

  private async open(look: number): Promise<void> {
    const { means } = this;
    const opened = await means.open().catch(() => null);
    if (!opened || "why" in opened) {
      if (look !== this.look) return;
      return opened ? this.over({ at: "failed", why: opened.why }) : this.dropped();
    }
    const socket = means.dial(opened.ticket);
    // The owner left meanwhile. The machine waits for nobody once it hears so.
    if (look !== this.look) return void socket.addEventListener("open", () => socket.close(1000, "left"));
    this.socket = socket;
    let drawnAt: number | null = null;
    socket.addEventListener("open", () => this.tell());
    socket.addEventListener("message", ({ data }) => {
      if (look !== this.look) return;
      const waits = screenWaiting(data);
      if (waits !== undefined) means.waits(waits);
      if (data === SCREEN_INSTALLING) means.report({ at: "installing" });
      if (data !== SCREEN_READY) return;
      means.draw(socket).then(
        () => {
          if (look !== this.look) return;
          drawnAt = Date.now();
          means.report({ at: "live" });
        },
        (error) => {
          if (look !== this.look) return;
          console.error("screen:", error);
          this.stop();
          means.report({ at: "failed", why: UNDRAWN });
        },
      );
    });
    socket.addEventListener("close", ({ code, reason }) => {
      if (look !== this.look) return;
      this.socket = null;
      if (code === 1000 && reason === SCREEN_IDLE) return this.over({ at: "paused" });
      if (code === SCREEN_FAILED) return this.over({ at: "failed", why: reason });
      if (drawnAt !== null && Date.now() - drawnAt >= HELD_MS) this.tries = 0;
      this.dropped();
    });
  }

  private dropped(): void {
    const after = AGAIN_MS[this.tries++];
    if (after === undefined) this.over({ at: "failed", why: LOST });
    else this.connect(after);
  }

  private over(state: ScreenState): void {
    this.going = false;
    this.means.report(state);
  }
}
