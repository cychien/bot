// VNC's protocol (RFC 6143 and its extensions), as far as the box reads it: where each message ends, and the few it
// writes itself. A message it does not know passes as it came.

export const ENCODING = {
  raw: 0,
  h264: 50,
  desktopSize: -223,
  cursor: -239,
  leastWork: -256,
  keyByPlace: -258,
  lights: -261,
  screens: -308,
  fence: -312,
  moreButtons: -316,
  vmwareCursor: 0x574d5664,
} as const;

/** The first byte of what a device sends. */
export const FROM_DEVICE = { pixels: 0, encodings: 2, ask: 3, key: 4, pointer: 5, cut: 6, continuous: 150, fence: 248, power: 250, size: 251, keyByPlace: 255 } as const;
/** The first byte of what a display sends. */
export const FROM_DISPLAY = { update: 0, colors: 1, bell: 2, cut: 3, endOfContinuous: 150, fence: 248, power: 250 } as const;

const REQUEST = 1 << 31;
const AFTER_WHAT_CAME_BEFORE = 1;
const LAST_RECT = -224;
const NAME = -307;

/** How long the message at the start of `bytes` is, or null while too little of it is there to tell. */
type Length = (bytes: Buffer) => number | null;

export const deviceMessage: Length = (bytes) => {
  const from = (needed: number, length: () => number) => (bytes.length < needed ? null : length());
  switch (bytes[0]) {
    case undefined: return null;
    case FROM_DEVICE.pixels: return 20;
    case FROM_DEVICE.encodings: return from(4, () => 4 + 4 * bytes.readUInt16BE(2));
    case FROM_DEVICE.ask: return 10;
    case FROM_DEVICE.key: return 8;
    case FROM_DEVICE.pointer: return from(2, () => (bytes[1]! & 0x80 ? 7 : 6));
    case FROM_DEVICE.cut: return from(8, () => 8 + Math.abs(bytes.readInt32BE(4)));
    case FROM_DEVICE.continuous: return 10;
    case FROM_DEVICE.fence: return from(9, () => 9 + bytes[8]!);
    case FROM_DEVICE.power: return 4;
    case FROM_DEVICE.size: return from(7, () => 8 + 16 * bytes[6]!);
    case FROM_DEVICE.keyByPlace: return 12;
    default: return bytes.length;
  }
};

export const displayMessage: Length = (bytes) => {
  const from = (needed: number, length: () => number) => (bytes.length < needed ? null : length());
  switch (bytes[0]) {
    case undefined: return null;
    case FROM_DISPLAY.update: return update(bytes);
    case FROM_DISPLAY.colors: return from(6, () => 6 + 6 * bytes.readUInt16BE(4));
    case FROM_DISPLAY.bell: return 1;
    case FROM_DISPLAY.cut: return from(8, () => 8 + Math.abs(bytes.readInt32BE(4)));
    case FROM_DISPLAY.endOfContinuous: return 1;
    case FROM_DISPLAY.fence: return from(9, () => 9 + bytes[8]!);
    case FROM_DISPLAY.power: return 4;
    default: return bytes.length;
  }
};

/** An update holds as many rectangles as it says, or fewer where one is the last. Each is as long as its encoding makes it. */
const update: Length = (bytes) => {
  if (bytes.length < 4) return null;
  let at = 4;
  for (let left = bytes.readUInt16BE(2); left > 0; left--) {
    if (bytes.length < at + 12) return null;
    const encoding = bytes.readInt32BE(at + 8);
    const body = rectangle(bytes.subarray(at + 12), encoding, bytes.readUInt16BE(at + 4), bytes.readUInt16BE(at + 6));
    if (body === null) return null;
    at += 12 + body;
    if (encoding === LAST_RECT) return at;
  }
  return at;
};

/** Whether a message only tells that the display has another size, which it does on its own. */
export function tellsSize(message: Buffer): boolean {
  const encoding = message[0] === FROM_DISPLAY.update && message.length >= 16 ? message.readInt32BE(12) : null;
  return encoding === ENCODING.screens || encoding === ENCODING.desktopSize;
}

const PIXEL_BYTES = 4;

function rectangle(body: Buffer, encoding: number, width: number, height: number): number | null {
  const pixels = width * height * PIXEL_BYTES;
  switch (encoding) {
    case ENCODING.raw: return pixels;
    case ENCODING.cursor: return pixels + Math.ceil(width / 8) * height;
    case ENCODING.vmwareCursor: return body.length < 1 ? null : 2 + (body[0] === 0 ? 2 : 1) * pixels;
    case ENCODING.screens: return body.length < 1 ? null : 4 + 16 * body[0]!;
    case ENCODING.lights: return 1;
    case NAME: return body.length < 4 ? null : 4 + body.readUInt32BE(0);
    default: return 0;
  }
}

/** Cuts what arrives in pieces into messages. */
export class Messages {
  private held: Buffer = Buffer.alloc(0);
  private readonly length: Length;

  constructor(length: Length) {
    this.length = length;
  }

  *from(bytes: Buffer): Generator<Buffer> {
    this.held = this.held.length > 0 ? Buffer.concat([this.held, bytes]) : bytes;
    for (;;) {
      const length = this.length(this.held);
      if (length === null || length > this.held.length) return;
      const message = this.held.subarray(0, length);
      this.held = this.held.subarray(length);
      yield message;
    }
  }

  /** What there is of a message that is not all there. */
  get rest(): Buffer {
    return this.held;
  }
}

export function encodingsOf(message: Buffer): number[] {
  return Array.from({ length: message.readUInt16BE(2) }, (_, i) => message.readInt32BE(4 + 4 * i));
}

export function setEncodings(encodings: number[]): Buffer {
  const message = Buffer.alloc(4 + 4 * encodings.length);
  message[0] = FROM_DEVICE.encodings;
  message.writeUInt16BE(encodings.length, 2);
  encodings.forEach((encoding, i) => message.writeInt32BE(encoding, 4 + 4 * i));
  return message;
}

/** Asks the display for its top left `width` by `height` pixels: at once, or once something changed. */
export function ask(width: number, height: number, once: "now" | "changed"): Buffer {
  const message = Buffer.alloc(10);
  message[0] = FROM_DEVICE.ask;
  message[1] = once === "changed" ? 1 : 0;
  message.writeUInt16BE(width, 6);
  message.writeUInt16BE(height, 8);
  return message;
}

/** The device answers this once it is through with what came before. */
export const FENCE = (() => {
  const message = Buffer.alloc(9);
  message[0] = FROM_DISPLAY.fence;
  message.writeInt32BE(REQUEST | AFTER_WHAT_CAME_BEFORE, 4);
  return message;
})();
