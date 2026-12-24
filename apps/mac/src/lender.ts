// Lends this computer's internet connection to the owner's own bots. A bot's machine names a website, and a connection to
// it is made from here. Nothing else can be reached this way: not this computer, not another device near it.
import { lookup as resolve } from "node:dns/promises";
import { BlockList, type Socket, connect, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { pipeline } from "node:stream/promises";
import type { Asked } from "../../../services/box/src/companion/mux.ts";

const PORTS = new Set([80, 443]);
const REACHED_WITHIN_MS = 15_000;
const ONE_ADDRESS_MS = 3_000;
const KEEP_ALIVE_MS = 60_000;
const COUNT_MS = 1_000;

/** Every range that is not the internet's: https://www.iana.org/assignments/iana-ipv4-special-registry */
const NOT_PUBLIC = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const;

/** The networks this computer is in, which can have public addresses, as in many offices. */
function own(): string[] {
  return Object.values(networkInterfaces()).flatMap((addresses) => (addresses ?? []).flatMap(({ family, cidr }) => (family === "IPv4" && cidr ? [cidr] : [])));
}

/** Whether an address is on the internet and not near this computer. */
export function isPublic(address: string, near: readonly string[] = own()): boolean {
  if (isIP(address) !== 4) return false;
  const not = new BlockList();
  for (const [net, bits] of NOT_PUBLIC) not.addSubnet(net, bits);
  for (const cidr of near) {
    const [net, bits] = cidr.split("/");
    not.addSubnet(net!, Number(bits));
  }
  return !not.check(address);
}

/** The addresses that a name has, of the older kind alone. The newer ones of a home cannot be told from the internet's. */
const lookUp = async (host: string) => (await resolve(host, { family: 4, all: true })).map(({ address }) => address);

function dial(host: string, addresses: string[], port: number): Promise<Socket> {
  return new Promise((reached, fail) => {
    const socket = connect({
      host,
      port,
      allowHalfOpen: true,
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: ONE_ADDRESS_MS,
      lookup: (_name, _options, tell) => tell(null, addresses.map((address) => ({ address, family: 4 }))),
    });
    socket.setTimeout(REACHED_WITHIN_MS, () => socket.destroy(new Error("ETIMEDOUT")));
    socket.once("error", fail);
    socket.once("connect", () => {
      socket.setTimeout(0);
      socket.setNoDelay(true);
      socket.setKeepAlive(true, KEEP_ALIVE_MS);
      socket.off("error", fail);
      reached(socket);
    });
  });
}

export class Lender {
  /** Hears of what each site takes, in bytes both ways, about once a second. */
  private readonly used: (host: string, bytes: number) => void;
  private readonly lookUp: (host: string) => Promise<string[]>;
  private readonly dial: typeof dial;

  constructor(used: (host: string, bytes: number) => void, parts: { lookUp?: (host: string) => Promise<string[]>; dial?: typeof dial } = {}) {
    this.used = used;
    this.lookUp = parts.lookUp ?? lookUp;
    this.dial = parts.dial ?? dial;
  }

  /** A connection to a website, or an error with the reason why there is none. */
  async reach(host: string, port: number): Promise<Socket> {
    if (!/^[a-z0-9._-]{1,253}$/i.test(host) || isIP(host) || !PORTS.has(port)) throw new Error("not allowed");
    try {
      const addresses = await this.lookUp(host);
      const reachable = addresses.filter((address) => isPublic(address));
      if (addresses.length && !reachable.length) throw new Error("not allowed");
      const far = await this.dial(host, reachable, port);
      this.count(host, far);
      return far;
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      throw new Error(code ?? message);
    }
  }

  /** A bot's machine wants a connection to `target`, such as `tcp:www.example.com:443`. */
  readonly asked = async (target: string, { accept, refuse }: Asked): Promise<void> => {
    const [, host = "", port] = /^tcp:([^:]+):(\d{1,5})$/.exec(target) ?? [];
    let far: Socket;
    try {
      far = await this.reach(host, Number(port));
    } catch (error) {
      return refuse((error as Error).message);
    }
    const near = accept();
    await pipeline(near, far, near).catch(() => {});
  };

  private count(host: string, far: Socket): void {
    let counted = 0;
    const count = () => {
      const bytes = far.bytesRead + far.bytesWritten - counted;
      counted += bytes;
      if (bytes > 0) this.used(host, bytes);
    };
    const counting = setInterval(count, COUNT_MS);
    far.once("close", () => {
      clearInterval(counting);
      count();
    });
  }
}
