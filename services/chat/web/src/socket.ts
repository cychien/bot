import type { ClientFrame, ServerFrame } from "../../src/clientwire";
import { LinkStatus, type LinkState } from "./linkStatus";

export type { LinkState };

const RETRY_MAX_MS = 5_000;
const OPEN_MS = 10_000;
/** The first answer can bring every chat, which takes a slow network a while, and giving up would ask for it all again. */
const FIRST_ANSWER_MS = 60_000;
/** How often a page in front of someone asks whether its link still leads anywhere, and how long the answer may take. A
 * socket whose network went away, or that its device slept through, looks open for minutes. */
const PING_MS = 15_000;
const ANSWER_MS = 5_000;
/** The last event this device has, and the account whose log it counts in. */
export interface Cursor {
  seq: number | null;
  account: string | null;
}

/** The client's one WebSocket to the Desk: it says hello on every open and reconnects with backoff until closed. */
export class Link {
  private ws: WebSocket | null = null;
  private retry = 0;
  private stopped = true;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Gives the socket up unless it says something first. */
  private silence: ReturnType<typeof setTimeout> | undefined;
  private pings: ReturnType<typeof setInterval> | undefined;
  private readonly status: LinkStatus;

  constructor(
    private readonly onFrame: (frame: ServerFrame) => void,
    onState: (state: LinkState) => void,
    private readonly cursor: () => Cursor,
  ) {
    this.status = new LinkStatus(onState);
  }

  start(): void {
    this.stopped = false;
    this.open();
    window.addEventListener("online", this.reconnectNow);
    window.addEventListener("offline", this.giveUp);
    document.addEventListener("visibilitychange", this.check);
    this.pings = setInterval(this.check, PING_MS);
  }

  stop(): void {
    this.stopped = true;
    window.removeEventListener("online", this.reconnectNow);
    window.removeEventListener("offline", this.giveUp);
    document.removeEventListener("visibilitychange", this.check);
    clearInterval(this.pings);
    clearTimeout(this.timer);
    this.heard();
    this.status.settle();
    this.ws?.close(1000, "bye");
    this.ws = null;
  }

  /** Returns whether it went. A link that only looks open says so too, until the check it gets here. */
  send(frame: ClientFrame): boolean {
    const open = this.ws?.readyState === WebSocket.OPEN;
    if (open) this.ws!.send(JSON.stringify(frame));
    this.check();
    return open;
  }

  private readonly check = (): void => {
    if (this.stopped || document.hidden || this.silence !== undefined) return;
    if (this.ws?.readyState !== WebSocket.OPEN) return this.reconnectNow();
    this.ws.send("ping");
    this.expect(ANSWER_MS);
  };

  private readonly reconnectNow = (): void => {
    if (this.stopped || this.ws?.readyState === WebSocket.OPEN) return;
    this.retry = 0;
    this.open();
  };

  private readonly giveUp = (): void => {
    const ws = this.ws;
    if (!ws) return;
    this.ws = null;
    ws.close();
    this.dropped();
  };

  private expect(ms: number): void {
    this.heard();
    this.silence = setTimeout(this.giveUp, ms);
  }

  private heard(): void {
    clearTimeout(this.silence);
    this.silence = undefined;
  }

  private dropped(): void {
    this.heard();
    this.status.dropped();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.open(), Math.min(RETRY_MAX_MS, 500 * 2 ** this.retry++));
  }

  private open(): void {
    clearTimeout(this.timer);
    this.status.connecting();
    const { seq: since, account } = this.cursor();
    const url = new URL("/v1/client/connect", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("hello", "info");
    if (since !== null) url.searchParams.set("since", String(since));
    if (account !== null) url.searchParams.set("account", account);
    this.ws?.close();
    const ws = new WebSocket(url);
    this.ws = ws;
    this.expect(OPEN_MS);
    let opened = false;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      opened = true;
      this.expect(FIRST_ANSWER_MS);
      this.retry = 0;
      this.status.opened();
      const legacyHello: ClientFrame = { t: "hello", since, caps: ["info"], timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, language: navigator.language };
      this.send(legacyHello);
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      this.heard();
      if (event.data === "pong") return;
      try {
        this.onFrame(JSON.parse(String(event.data)) as ServerFrame);
      } catch {
        // a frame this build does not know
      }
    };
    ws.onclose = async (event) => {
      if (this.ws !== ws || this.stopped) return;
      this.ws = null;
      this.dropped();
      // A refused upgrade tells the page nothing; the session route says whether it was the sign-in.
      if (event.code !== 1008 && (opened || !(await signedOut()))) return;
      if (this.stopped) return;
      this.stop();
      this.status.signedOut();
    };
  }
}

async function signedOut(): Promise<boolean> {
  try {
    return (await fetch("/v1/client/me", { credentials: "same-origin", signal: AbortSignal.timeout(OPEN_MS) })).status === 401;
  } catch {
    return false;
  }
}
