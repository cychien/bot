// Chrome's way to the owner's computer: a SOCKS5 proxy (RFC 1928) that takes connections from this machine alone. Chrome
// gives it the names of sites and not their addresses, so the far end looks them up.
import { once } from "node:events";
import { type Server, type Socket, createServer } from "node:net";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";

const VERSION = 5;
const CONNECT = 1;
const NAME = 3;
const ASKS_WITHIN_MS = 10_000;
const ANSWER = { yes: 0, failed: 1, notThere: 4, refused: 5, otherCommand: 7, otherAddress: 8 } as const;

export function socks(connect: (host: string, port: number) => Promise<Duplex>): Server {
  return createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => {});
    socket.setTimeout(ASKS_WITHIN_MS, () => socket.destroy());
    void serve(socket, connect).catch(() => socket.destroy());
  });
}

async function serve(socket: Socket, connect: (host: string, port: number) => Promise<Duplex>): Promise<void> {
  const take = taking(socket);
  const [version, methods] = await take(2);
  if (version !== VERSION) throw new Error("not SOCKS5");
  await take(methods!);
  socket.write(Buffer.from([VERSION, 0]));

  const [, command, , kind] = await take(4);
  if (command !== CONNECT) return say(socket, ANSWER.otherCommand);
  if (kind !== NAME) return say(socket, ANSWER.otherAddress);
  const host = (await take((await take(1))[0]!)).toString();
  const port = (await take(2)).readUInt16BE(0);
  socket.setTimeout(0);

  let far: Duplex;
  try {
    far = await connect(host, port);
  } catch (error) {
    const { message } = error as Error;
    return say(socket, message === "ENOTFOUND" ? ANSWER.notThere : message === "ECONNREFUSED" ? ANSWER.refused : ANSWER.failed);
  }
  say(socket, ANSWER.yes);
  await pipeline(socket, far, socket);
}

function say(socket: Socket, answer: number): void {
  const message = Buffer.from([VERSION, answer, 0, 1, 0, 0, 0, 0, 0, 0]);
  if (answer === ANSWER.yes) socket.write(message);
  else socket.end(message);
}

/** Reads the next bytes of what it says, however they arrive. Chrome says no more until it is answered. */
function taking(socket: Socket): (bytes: number) => Promise<Buffer> {
  let held: Buffer = Buffer.alloc(0);
  return async (bytes) => {
    while (held.length < bytes) {
      const more = socket.read() as Buffer | null;
      if (more) held = Buffer.concat([held, more]);
      else await once(socket, "readable");
    }
    const taken = held.subarray(0, bytes);
    held = held.subarray(bytes);
    return taken;
  };
}
