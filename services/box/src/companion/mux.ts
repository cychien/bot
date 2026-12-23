// Many connections over one WebSocket, between a bot's machine and its owner's computer. Each side sends only as much of a
// connection as the other has room for, so one that stalls holds up no other and fills no memory on the way.
//
// A message is its kind (1 byte), the number of its connection (4 bytes), and what belongs to it.
import { Duplex } from "node:stream";

const OPEN = 1;
const OPENED = 2;
const DATA = 3;
const TOOK = 4;
const END = 5;
const GONE = 6;
const HEAD = 5;

/** How much may be on its way before the other side took it: of one connection, and of all together. */
const OF_ONE = 1 << 20;
const OF_ALL = 8 << 20;
const PIECE = 1 << 16;
const MOST_CONNECTIONS = 512;

/** Says yes or no to a connection that the other side asked for. */
export interface Asked {
  accept(): Duplex;
  refuse(why: string): void;
}

export class Mux {
  private readonly send: (message: Buffer) => void;
  private readonly asked: (target: string, answer: Asked) => void;
  private readonly connections = new Map<number, Connection>();
  private last = 0;
  private under = 0;

  /** Only one side opens connections. The other names what it does with each in `asked`. */
  constructor(send: (message: Buffer) => void, asked: (target: string, answer: Asked) => void = (_, { refuse }) => refuse("not here")) {
    this.send = send;
    this.asked = asked;
  }

  get size(): number {
    return this.connections.size;
  }

  /** A connection to `target`, once the other side has it. Fails with the other side's reason. */
  open(target: string): Promise<Duplex> {
    const connection = this.begin(++this.last);
    this.say(OPEN, connection.id, Buffer.from(target));
    return new Promise((ready, fail) => {
      connection.once("opened", () => ready(connection));
      connection.once("error", fail);
    });
  }

  receive(message: Buffer): void {
    if (message.length < HEAD) return;
    const [kind, id, body] = [message[0], message.readUInt32BE(1), message.subarray(HEAD)];
    if (kind === OPEN) return this.ask(id, body.toString());
    const connection = this.connections.get(id);
    if (!connection) return;
    if (kind === OPENED) connection.emit("opened");
    else if (kind === DATA) this.arrive(connection, body);
    else if (kind === TOOK && body.length === 4) this.took(connection, body.readUInt32BE(0));
    else if (kind === END) connection.push(null);
    else if (kind === GONE) connection.leave(body.toString() || "closed");
  }

  /** The WebSocket is gone, and all of its connections with it. */
  end(): void {
    for (const connection of this.connections.values()) connection.leave("closed");
  }

  private begin(id: number): Connection {
    const connection = new Connection(id, {
      carry: () => this.carry(connection),
      took: (bytes) => this.say(TOOK, id, uint32(bytes)),
      ended: () => this.say(END, id),
      left: (why) => {
        this.connections.delete(id);
        this.under -= connection.under;
        if (why !== null) this.say(GONE, id, Buffer.from(why));
        this.carryAll();
      },
    });
    this.connections.set(id, connection);
    return connection;
  }

  private ask(id: number, target: string): void {
    const refuse = (why: string) => this.say(GONE, id, Buffer.from(why));
    if (this.connections.has(id) || this.connections.size >= MOST_CONNECTIONS) return refuse("too many");
    this.asked(target, {
      refuse,
      accept: () => {
        this.say(OPENED, id);
        return this.begin(id);
      },
    });
  }

  private arrive(connection: Connection, body: Buffer): void {
    if (connection.unread + body.length > OF_ONE) return void connection.destroy(new Error("sent more than there was room for"));
    connection.unread += body.length;
    connection.push(body);
  }

  private took(connection: Connection, bytes: number): void {
    const taken = Math.min(bytes, connection.under);
    connection.under -= taken;
    this.under -= taken;
    this.carryAll();
  }

  private carryAll(): void {
    for (const connection of this.connections.values()) this.carry(connection);
  }

  private carry(connection: Connection): void {
    while (connection.waiting && connection.waiting.bytes.length > 0) {
      const room = Math.min(PIECE, OF_ONE - connection.under, OF_ALL - this.under);
      if (room <= 0) return;
      const piece = connection.waiting.bytes.subarray(0, room);
      connection.waiting.bytes = connection.waiting.bytes.subarray(room);
      connection.under += piece.length;
      this.under += piece.length;
      this.say(DATA, connection.id, piece);
    }
    const written = connection.waiting?.done;
    connection.waiting = null;
    written?.();
  }

  private say(kind: number, id: number, body: Buffer = Buffer.alloc(0)): void {
    const head = Buffer.alloc(HEAD);
    head[0] = kind;
    head.writeUInt32BE(id, 1);
    this.send(Buffer.concat([head, body]));
  }
}

interface Way {
  carry(): void;
  took(bytes: number): void;
  ended(): void;
  /** `why` is null when the other side knows. */
  left(why: string | null): void;
}

class Connection extends Duplex {
  readonly id: number;
  private readonly way: Way;
  private known = false;
  /** Sent, and not taken yet. */
  under = 0;
  /** Arrived, and the other side does not know yet that it was read. */
  unread = 0;
  waiting: { bytes: Buffer; done: () => void } | null = null;

  constructor(id: number, way: Way) {
    super();
    this.id = id;
    this.way = way;
    // A stream that ended asks for no more, so what it held until then is told of here.
    this.once("end", () => this._read());
  }

  /** The other side ended it. */
  leave(why: string): void {
    this.known = true;
    this.destroy(new Error(why));
  }

  override _write(bytes: Buffer, _encoding: BufferEncoding, done: () => void): void {
    this.waiting = { bytes, done };
    this.way.carry();
  }

  override _read(): void {
    if (this.unread === 0) return;
    this.way.took(this.unread);
    this.unread = 0;
  }

  override _final(done: () => void): void {
    this.way.ended();
    done();
  }

  override _destroy(error: Error | null, done: (error: Error | null) => void): void {
    this.waiting = null;
    const whole = this.readableEnded && this.writableFinished;
    this.way.left(this.known || whole ? null : (error?.message ?? "closed"));
    done(error);
  }
}

function uint32(n: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(n);
  return bytes;
}
