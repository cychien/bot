import type { ClientFrame, ServerFrame } from "../../src/clientwire";
import { LinkStatus, type LinkState } from "./linkStatus";

export type { LinkState };

/** The client's one WebSocket to the Desk: it says hello on every open and reconnects with backoff until closed. */
export class Link {
  private ws: WebSocket | null = null;
  private retry = 0;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly status: LinkStatus;

  constructor(
    private readonly onFrame: (frame: ServerFrame) => void,
    onState: (state: LinkState) => void,
    private readonly since: () => number | null,
  ) {
    this.status = new LinkStatus(onState);
  }

  start(): void {
    this.stopped = false;
    this.open();
    window.addEventListener("online", this.reconnectNow);
  }

  stop(): void {
    this.stopped = true;
    window.removeEventListener("online", this.reconnectNow);
    if (this.timer) clearTimeout(this.timer);
    this.status.settle();
    this.ws?.close(1000, "bye");
    this.ws = null;
  }

  send(frame: ClientFrame): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  private readonly reconnectNow = () => {
    if (this.stopped || this.ws?.readyState === WebSocket.OPEN) return;
    if (this.timer) clearTimeout(this.timer);
    this.retry = 0;
    this.open();
  };

  private open(): void {
    this.status.connecting();
    const since = this.since();
    const url = new URL("/v1/client/connect", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("hello", "info");
    if (since !== null) url.searchParams.set("since", String(since));
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.status.opened();
      const legacyHello: ClientFrame = { t: "hello", since, caps: ["info"], timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, language: navigator.language };
      this.send(legacyHello);
    };
    ws.onmessage = (event) => {
      try {
        this.onFrame(JSON.parse(String(event.data)) as ServerFrame);
      } catch {
        // a frame this build does not know
      }
    };
    let opened = false;
    ws.addEventListener("open", () => {
      opened = true;
    });
    ws.onclose = async (event) => {
      if (this.ws !== ws || this.stopped) return;
      this.ws = null;
      // A refused upgrade tells the page nothing; the session route says whether it was the sign-in.
      if (event.code === 1008 || (!opened && (await signedOut()))) {
        this.status.signedOut();
        return;
      }
      this.status.dropped();
      const wait = Math.min(15_000, 500 * 2 ** this.retry++);
      this.timer = setTimeout(() => this.open(), wait);
    };
  }
}

async function signedOut(): Promise<boolean> {
  try {
    return (await fetch("/v1/client/me", { credentials: "same-origin" })).status === 401;
  } catch {
    return false;
  }
}
