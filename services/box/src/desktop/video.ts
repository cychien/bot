// The screen as H.264, for a device that can decode it (video.c encodes). The device keeps speaking VNC with the display:
// keys, the pointer and the shape of the cursor pass as they are. Only the display's own pictures do not. It is asked for
// a single pixel, so what it sends is short and of a known length, and the encoder's pictures go in between.
//
// A fence follows each picture, and the device answers it once it is through with the picture. The fastest answer tells
// how long the way is, and each shows a rate that the line has at least. Little more than that is ever on its way, so a
// slow line costs pictures and sharpness, and what the owner does still shows without delay.
import { ENCODING, FENCE, FROM_DEVICE, FROM_DISPLAY, Messages, ask, deviceMessage, displayMessage, encodingsOf, setEncodings, tellsSize } from "./rfb.ts";

export interface Encoder {
  /** Lets one more picture go, once there is one. */
  next(): void;
  /** The most kbit a picture may take from now on. */
  limit(kbits: number): void;
  /** The device moves the pointer, and so draws it itself. */
  held(): void;
  end(): void;
}

export interface Encoded {
  /** A FramebufferUpdate with the picture. */
  picture: (update: Buffer) => void;
  /** It ended on its own. */
  ended: () => void;
}

interface Means {
  toDevice: (bytes: Buffer) => void;
  toDisplay: (bytes: Buffer) => void;
  /** The owner pressed a key, or used the pointer. */
  touched: () => void;
  /** Whether the device said that it decodes H.264. What it tells the display does not say so for every browser. */
  decodes: () => boolean;
  /** Null where this machine has no encoder yet. */
  encode: (on: Encoded) => Encoder | null;
  now: () => number;
}

/** What a display may still send beside our pictures. */
const PASSES = new Set<number>([ENCODING.raw, ENCODING.desktopSize, ENCODING.screens, ENCODING.cursor, ENCODING.vmwareCursor, ENCODING.keyByPlace, ENCODING.lights, ENCODING.moreButtons]);
const TOUCHES = new Set<number>([FROM_DEVICE.key, FROM_DEVICE.pointer, FROM_DEVICE.cut, FROM_DEVICE.keyByPlace]);
/** The version of VNC, the kind of sign-in, and whether others may watch: what a device sends before its first message. */
const GREETING = [12, 1, 1];

/** The encoder takes the pointer for the device's for longer than this after it heard so. */
const HOLD_MS = 500;
/** How much longer than the way a picture may take, and how long all may take that much before the line counts as
 * slower: for a moment, the device itself may be busy. */
const LATE_MS = 50;
const SLOWER_AFTER_MS = 500;
/** Answers differ by this much for no reason. */
const BLUR_MS = 10;
/** How much of what the line carries in a second one picture may take. */
const SHARE = 1 / 40;
/** The most kbit a picture takes: at first, on the slowest line, and on the fastest. */
export const KBITS = { first: 800, least: 60, most: 2_500 };
const BYTES = 1000 / 8;

interface Sent {
  at: number;
  bytes: number;
  /** What was on its way with it. */
  among: number;
}

export class Video {
  private readonly means: Means;
  private readonly greeting = [...GREETING];
  private readonly device = new Messages((bytes) => this.greeting[0] ?? deviceMessage(bytes));
  private display = new Messages(displayMessage);
  private encoder: Encoder | null = null;
  /** What the device said it can show, for the display's own pictures. */
  private encodings: Buffer | null = null;
  private asked: Buffer | null = null;
  /** What the display said of its size. The device hears of it with the first picture in that size. */
  private size: Buffer = Buffer.alloc(0);
  private waiting: Buffer[] = [];
  private readonly sent: Sent[] = [];
  private under = 0;
  /** How long the way there and back is, in milliseconds. */
  private way = Infinity;
  /** The bytes that the line carries in a millisecond, once a picture has shown it. */
  private carries = 0;
  /** Since when every picture was late. */
  private lateSince: number | null = null;
  private full = false;
  private kbits = KBITS.first;
  private heldAt = -Infinity;

  constructor(means: Means) {
    this.means = means;
  }

  fromDevice(bytes: Buffer): void {
    for (const message of this.device.from(bytes)) {
      if (this.greeting.shift() !== undefined) this.means.toDisplay(message);
      else this.hear(message);
    }
  }

  fromDisplay(bytes: Buffer): void {
    if (!this.encoder) return this.means.toDevice(bytes);
    for (const message of this.display.from(bytes)) {
      if (tellsSize(message)) this.size = Buffer.from(message);
      else this.means.toDevice(message);
      if (message[0] === FROM_DISPLAY.update) this.means.toDisplay(ask(1, 1, "changed"));
    }
    this.show();
  }

  end(): void {
    this.encoder?.end();
    this.encoder = null;
  }

  private hear(message: Buffer): void {
    if (TOUCHES.has(message[0]!)) this.means.touched();
    if (message[0] === FROM_DEVICE.pointer && this.means.now() - this.heldAt >= HOLD_MS) {
      this.heldAt = this.means.now();
      this.encoder?.held();
    }
    if (message[0] === FROM_DEVICE.encodings) return this.begin(message);
    if (this.encoder && message[0] === FROM_DEVICE.fence) return this.arrived();
    if (message[0] === FROM_DEVICE.ask) this.asked = Buffer.from(message);
    if (this.encoder && message[0] === FROM_DEVICE.ask) return;
    this.means.toDisplay(message);
  }

  private begin(message: Buffer): void {
    this.encodings = Buffer.from(message);
    const can = encodingsOf(message);
    if (!this.encoder && this.means.decodes() && can.includes(ENCODING.fence)) {
      this.display = new Messages(displayMessage);
      this.encoder = this.means.encode({ picture: (update) => this.take(update), ended: () => this.fallBack() });
      if (this.encoder) this.send(FENCE, 0);
      this.encoder?.next();
    }
    if (!this.encoder) return this.means.toDisplay(message);
    // The display compares all that changed with what it was, unless it is told to save work rather than bytes.
    this.means.toDisplay(setEncodings([...can.filter((encoding) => PASSES.has(encoding)), ENCODING.leastWork]));
    this.means.toDisplay(ask(1, 1, "now"));
  }

  /** The display's own pictures from here on. */
  private fallBack(): void {
    if (!this.encoder) return;
    this.encoder = null;
    this.waiting = [];
    this.means.toDevice(Buffer.concat([this.size, this.display.rest]));
    this.size = Buffer.alloc(0);
    this.means.toDisplay(this.encodings!);
    if (!this.asked) return;
    this.asked[1] = 0;
    this.means.toDisplay(this.asked);
  }

  private take(update: Buffer): void {
    this.waiting.push(update);
    this.show();
  }

  /** Between two messages of the display, never within one. */
  private show(): void {
    if (this.display.rest.length > 0) return;
    for (const update of this.waiting.splice(0)) {
      this.send(Buffer.concat([update, FENCE]), update.length);
      this.full = true;
      this.letNext();
    }
  }

  private send(message: Buffer, bytes: number): void {
    this.under += bytes;
    this.sent.push({ at: this.means.now(), bytes, among: this.under });
    this.means.toDevice(message);
  }

  private arrived(): void {
    const picture = this.sent.shift();
    if (!picture) return;
    this.under -= picture.bytes;
    const took = this.means.now() - picture.at;
    this.way = Math.min(this.way, took);
    this.learn(picture, took);
    this.fit();
    this.letNext();
  }

  /** All that was on its way arrived within the time a picture took, and the picture itself within what that was longer
   * than the way. So the line carries as much as either says, or more. */
  private learn(picture: Sent, took: number): void {
    const now = this.means.now();
    const carries = Math.max(picture.among / took, picture.bytes / Math.max(BLUR_MS, took - this.way));
    this.lateSince = took > this.way + LATE_MS ? (this.lateSince ?? now) : null;
    const slower = this.lateSince !== null && now - this.lateSince >= SLOWER_AFTER_MS;
    if (slower) this.lateSince = null;
    this.carries = slower ? carries : Math.max(this.carries, carries);
  }

  private letNext(): void {
    if (!this.full || !this.encoder || (this.sent.length > 0 && this.under + this.kbits * BYTES > this.room())) return;
    this.full = false;
    this.encoder.next();
  }

  /** The most bytes that may be on their way. */
  private room(): number {
    return this.carries ? this.carries * (this.way + LATE_MS) : 2 * KBITS.first * BYTES;
  }

  private fit(): void {
    if (!this.carries) return;
    const kbits = Math.round(Math.min(KBITS.most, Math.max(KBITS.least, ((this.carries * 1000) / BYTES) * SHARE)));
    if (Math.abs(kbits - this.kbits) < this.kbits / 10) return;
    this.kbits = kbits;
    this.encoder?.limit(kbits);
  }
}
