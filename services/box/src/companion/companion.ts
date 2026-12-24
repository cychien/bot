// The way to the owner's computer. The Bucky app there (apps/mac) lends this machine what it lacks, and the Desk says what
// that is and whether it can be had now. A link opens when something here first asks for it, and ends once it carried
// nothing for a while, or as the machine goes to sleep.
import type { Duplex } from "node:stream";
import { COMPANION_PING, COMPANION_PONG, type DeskFrame, type Lent, PAIRED } from "../../../chat/src/wire.ts";
import type { BoxConfig } from "../config.ts";
import { type Dial, dialWebSocket } from "../terminal.ts";
import { Mux } from "./mux.ts";

/** What keeps the owner's computer from being reached, as the reason of a connection that failed. */
export const AWAY = "away";
/** How long the owner's computer may take to come. It dials from far away. */
const COMES_WITHIN_MS = 10_000;
export const IDLE_MS = 60_000;
/** A side that lost its network does not say so. One that owes an answer for this long is asked, and then given up. */
export const QUIET_MS = 5_000;

interface Link {
  mux: Promise<Mux>;
  linked(ticket: string | null): void;
  /** Ends it when it is dead or of no more use. */
  look(): void;
  end(): void;
}

export class Companion {
  /** What the owner lends, whether or not it can be had now. */
  lends: readonly Lent[] = [];
  /** Hears of every change in what is lent, and what can be had. */
  changed: () => void = () => {};
  private here: readonly Lent[] = [];
  private readonly links = new Map<Lent, Link>();
  private readonly config: Pick<BoxConfig, "desk" | "botToken">;
  private readonly ask: (wants: Lent) => void;
  private readonly dial: Dial;
  private readonly now: () => number;

  constructor(config: Pick<BoxConfig, "desk" | "botToken">, ask: (wants: Lent) => void, dial: Dial = dialWebSocket, now: () => number = Date.now) {
    this.config = config;
    this.ask = ask;
    this.dial = dial;
    this.now = now;
  }

  has(what: Lent): boolean {
    return this.here.includes(what);
  }

  told({ lends, here }: Pick<Extract<DeskFrame, { t: "companion" }>, "lends" | "here">): void {
    this.lends = lends;
    this.here = here;
    this.changed();
  }

  linked({ wants, ticket }: Extract<DeskFrame, { t: "companion-link" }>): void {
    this.links.get(wants)?.linked(ticket);
  }

  /** A connection to `target`, as the owner's computer reaches it. */
  async open(what: Lent, target: string): Promise<Duplex> {
    if (!this.has(what)) throw new Error(AWAY);
    const mux = await (this.links.get(what) ?? this.link(what)).mux;
    return mux.open(target);
  }

  look(): void {
    for (const link of this.links.values()) link.look();
  }

  close(): void {
    for (const link of this.links.values()) link.end();
  }

  private link(what: Lent): Link {
    let socket: WebSocket | null = null;
    let mux: Mux | null = null;
    let [heardAt, saidAt, usedAt] = [this.now(), 0, this.now()];
    let asked = false;
    let come!: (mux: Mux) => void;
    let stayAway!: (error: Error) => void;

    const end = () => {
      if (this.links.get(what) === link) this.links.delete(what);
      clearTimeout(late);
      stayAway(new Error(AWAY));
      mux?.end();
      socket?.close(1000, "done");
    };
    const late = setTimeout(end, COMES_WITHIN_MS);
    const say = (message: string | Buffer) => {
      if (socket?.readyState !== WebSocket.OPEN) return;
      if (saidAt <= heardAt) saidAt = this.now();
      socket.send(message);
    };
    const link: Link = {
      mux: new Promise((ready, fail) => ([come, stayAway] = [ready, fail])),
      linked: (ticket) => {
        if (ticket === null) return end();
        if (socket) return;
        socket = this.dial(new URL(`/v1/box/companion/${ticket}`, this.config.desk).href, { Authorization: `Bearer ${this.config.botToken}` });
        socket.binaryType = "arraybuffer";
        socket.onmessage = ({ data }) => {
          heardAt = this.now();
          asked = false;
          if (data === PAIRED) {
            clearTimeout(late);
            come((mux = new Mux(say)));
          } else if (data !== COMPANION_PONG) mux?.receive(Buffer.from(data as ArrayBuffer));
        };
        socket.onclose = end;
        socket.onerror = () => {};
      },
      look: () => {
        if (!mux) return;
        const now = this.now();
        if (mux.size > 0) usedAt = now;
        else if (now - usedAt >= IDLE_MS) return end();
        if (saidAt <= heardAt || now - saidAt < QUIET_MS) return;
        if (now - saidAt >= 2 * QUIET_MS) return end();
        if (!asked) say(COMPANION_PING);
        asked = true;
      },
      end,
    };
    link.mux.catch(() => {});
    this.links.set(what, link);
    this.ask(what);
    return link;
  }
}
