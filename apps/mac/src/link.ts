// This computer's link to the owner's Desk (services/chat/src/computers.ts). It says what the owner lends their bots from
// here, brings notices, and tells when a bot's machine wants to come: that one gets a socket of its own (companion.ts there).
import { Mux } from "../../../services/box/src/companion/mux.ts";
import type { ComputerFrame, Notice, ToComputer } from "../../../services/chat/src/computerwire.ts";
import { COMPANION_PING, COMPANION_PONG } from "../../../services/chat/src/wire.ts";
import type { Lender } from "./lender.ts";

/** Often enough for the Desk, which takes a computer that says nothing for a minute as gone. */
const PING_MS = 20_000;
const PONG_WITHIN_MS = 10_000;
const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 60_000;
/** The Desk's word for a session that ended. */
const SIGNED_OUT = 1008;

export interface LinkParts {
  /** The client's origin, `https://app.<domain>`. */
  origin: string;
  /** The session cookie of the app, or null while nobody is signed in. */
  session(): Promise<string | null>;
  /** What the owner lends from here, as it is now. */
  says(): Omit<ComputerFrame, "t">;
  lender: Lender;
  notice(notice: Notice): void;
  /** The owner had this computer forgotten from another device. */
  forgotten(): void;
}

export class ComputerLink {
  private readonly parts: LinkParts;
  private socket: WebSocket | null = null;
  private readonly companions = new Set<WebSocket>();
  private retry: NodeJS.Timeout | null = null;
  private beat: NodeJS.Timeout | null = null;
  private failed = 0;
  private stopped = true;

  constructor(parts: LinkParts) {
    this.parts = parts;
  }

  /** Dials, or dials again at once: at the start, after a sign-in, a sleep, or a change of network. */
  start(): void {
    this.stop();
    this.stopped = false;
    this.failed = 0;
    void this.dial();
  }

  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.leave();
    this.hangUp();
  }

  /** Says again what the owner lends. What they lend no more ends at once. */
  say(): void {
    const says = this.parts.says();
    if (!says.ready || says.lends.length === 0) this.leave();
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ t: "computer", ...says } satisfies ComputerFrame));
  }

  private leave(): void {
    for (const companion of this.companions) companion.close(1000, "bye");
  }

  private async open(path: string): Promise<WebSocket | null> {
    const session = await this.parts.session();
    if (!session || this.stopped) return null;
    const { origin } = this.parts;
    return new WebSocket(new URL(path, origin.replace(/^http/, "ws")), { headers: { cookie: session, origin } } as WebSocketInit);
  }

  private async dial(): Promise<void> {
    const socket = await this.open("/v1/client/computer");
    if (!socket) return;
    if (this.socket) return socket.close();
    this.socket = socket;
    let heard = true;
    socket.onopen = () => {
      this.failed = 0;
      this.say();
      this.beat = setInterval(() => {
        heard = false;
        socket.send("ping");
        setTimeout(() => heard || this.gone(socket, 0), PONG_WITHIN_MS).unref();
      }, PING_MS);
    };
    socket.onmessage = ({ data }) => {
      heard = true;
      if (data !== "pong") void this.told(JSON.parse(String(data)) as ToComputer);
    };
    socket.onerror = () => {};
    socket.onclose = ({ code }) => this.gone(socket, code);
  }

  private hangUp(): void {
    if (this.beat) clearInterval(this.beat);
    this.socket?.close(1000, "bye");
    this.socket = null;
  }

  private gone(socket: WebSocket, code: number): void {
    if (this.socket !== socket) return;
    this.hangUp();
    if (this.stopped || code === SIGNED_OUT) return;
    const wait = Math.min(LAST_RETRY_MS, FIRST_RETRY_MS * 2 ** this.failed++);
    this.retry = setTimeout(() => void this.dial(), wait * (0.5 + Math.random() / 2));
  }

  private async told(frame: ToComputer): Promise<void> {
    if (frame.t === "notice") this.parts.notice(frame);
    else if (frame.t === "forgotten") this.parts.forgotten();
    else if (frame.t === "companion") await this.serve(frame.ticket);
  }

  /** Carries what one bot's machine wants from here, until either side ends it. */
  private async serve(ticket: string): Promise<void> {
    const { lends, ready } = this.parts.says();
    if (!ready || !lends.includes("network")) return;
    const socket = await this.open(`/v1/client/companion/${encodeURIComponent(ticket)}`);
    if (!socket) return;
    this.companions.add(socket);
    socket.binaryType = "arraybuffer";
    const mux = new Mux((message) => socket.readyState === WebSocket.OPEN && socket.send(message), (target, answer) => void this.parts.lender.asked(target, answer));
    socket.onmessage = ({ data }) => {
      if (data === COMPANION_PING) socket.send(COMPANION_PONG);
      else if (typeof data !== "string") mux.receive(Buffer.from(data as ArrayBuffer));
    };
    socket.onerror = () => {};
    socket.onclose = () => {
      this.companions.delete(socket);
      mux.end();
    };
  }
}
