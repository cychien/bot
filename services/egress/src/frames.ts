// The frames of one direction of a WebSocket (RFC 6455), read as they pass.
export const CLOSE = 0x08;
export const PING = 0x09;
export const PONG = 0x0a;

const CONTROL_LIMIT = 125;
const NOTHING = Buffer.alloc(0);

export interface Piece {
  /** As they came: a whole control frame, or some of a message. */
  bytes: Buffer;
  control?: { opcode: number; payload: Buffer };
}

function headOf(bytes: Buffer): { opcode: number; final: boolean; mask: Buffer | null; size: number; length: number } | null {
  if (bytes.length < 2) return null;
  const short = bytes[1]! & 0x7f;
  const masked = (bytes[1]! & 0x80) !== 0;
  const maskAt = short === 126 ? 4 : short === 127 ? 10 : 2;
  const size = maskAt + (masked ? 4 : 0);
  if (bytes.length < size) return null;
  const length = short === 126 ? bytes.readUInt16BE(2) : short === 127 ? Number(bytes.readBigUInt64BE(2)) : short;
  return { opcode: bytes[0]! & 0x0f, final: (bytes[0]! & 0x80) !== 0, mask: masked ? bytes.subarray(maskAt, size) : null, size, length };
}

export class Frames {
  private kept: Buffer = NOTHING;
  private passing = 0;
  private unfinished = false;

  /** Nothing is half said. */
  get between(): boolean {
    return this.kept.length === 0 && this.passing === 0 && !this.unfinished;
  }

  read(chunk: Buffer): Piece[] {
    const pieces: Piece[] = [];
    let bytes = this.kept.length ? Buffer.concat([this.kept, chunk]) : chunk;
    this.kept = NOTHING;
    while (bytes.length) {
      if (this.passing === 0) {
        const head = headOf(bytes);
        const control = head !== null && head.opcode >= CLOSE && head.length <= CONTROL_LIMIT;
        if (!head || (control && bytes.length < head.size + head.length)) {
          this.kept = bytes;
          return pieces;
        }
        if (control) {
          const whole = bytes.subarray(0, head.size + head.length);
          bytes = bytes.subarray(whole.length);
          const payload = Buffer.from(whole.subarray(head.size));
          if (head.mask) for (let i = 0; i < payload.length; i++) payload[i]! ^= head.mask[i % 4]!;
          pieces.push({ bytes: whole, control: { opcode: head.opcode, payload } });
          continue;
        }
        this.unfinished = !head.final;
        this.passing = head.size + head.length;
      }
      const part = bytes.subarray(0, this.passing);
      this.passing -= part.length;
      bytes = bytes.subarray(part.length);
      pieces.push({ bytes: part });
    }
    return pieces;
  }
}

/** A control frame, masked when a client sends it. */
export function control(opcode: number, payload: Buffer, from: "client" | "server"): Buffer {
  const masked = from === "client";
  return Buffer.concat([Buffer.from([0x80 | opcode, (masked ? 0x80 : 0) | payload.length]), Buffer.alloc(masked ? 4 : 0), payload]);
}

export function closing(code: number): Buffer {
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(code);
  return payload;
}
