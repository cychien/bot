import assert from "node:assert/strict";
import { test } from "node:test";
import { CLOSE, Frames, PING, type Piece, closing, control } from "../src/frames.ts";

function message(size: number, { opcode = 1, final = true, mask = null as Buffer | null } = {}): Buffer {
  const payload = Buffer.alloc(size, "abc");
  if (mask) for (let i = 0; i < size; i++) payload[i]! ^= mask[i % 4]!;
  const length = size < 126 ? Buffer.from([size]) : size < 65_536 ? Buffer.from([126, size >> 8, size & 0xff]) : Buffer.from([127, 0, 0, 0, 0, size >>> 24, (size >> 16) & 0xff, (size >> 8) & 0xff, size & 0xff]);
  if (mask) length[0]! |= 0x80;
  return Buffer.concat([Buffer.from([(final ? 0x80 : 0) | opcode]), length, mask ?? Buffer.alloc(0), payload]);
}

const join = (pieces: Piece[]) => Buffer.concat(pieces.map(({ bytes }) => bytes));
const MASK = Buffer.from([1, 2, 3, 4]);

test("passes every byte in order and finds each control frame, however the stream is cut", () => {
  const stream = Buffer.concat([message(5, { mask: MASK }), message(0), control(PING, Buffer.from("word"), "server"), message(300, { mask: MASK }), message(70_000), control(CLOSE, closing(4100), "client")]);
  for (const size of [1, 2, 3, 7, 125, 4_096, stream.length]) {
    const frames = new Frames();
    const pieces: Piece[] = [];
    for (let at = 0; at < stream.length; at += size) pieces.push(...frames.read(stream.subarray(at, at + size)));
    assert.ok(join(pieces).equals(stream), `cut every ${size}`);
    assert.deepEqual(pieces.flatMap(({ control: said }) => (said ? [[said.opcode, said.payload.toString("hex")]] : [])), [[PING, Buffer.from("word").toString("hex")], [CLOSE, "1004"]]);
    assert.equal(frames.between, true);
  }
});

test("reads what a control frame says through its mask", () => {
  const masked = Buffer.concat([Buffer.from([0x80 | CLOSE, 0x82]), MASK, Buffer.from([0x10 ^ 1, 0x04 ^ 2])]);
  const [piece] = new Frames().read(masked);
  assert.ok(piece!.bytes.equals(masked));
  assert.equal(piece!.control!.payload.readUInt16BE(0), 4100);
});

test("is between messages only when none is half said, a control frame within one aside", () => {
  const frames = new Frames();
  const whole = message(200);
  for (const [bytes, between] of [[whole.subarray(0, 1), false], [whole.subarray(1, 50), false], [whole.subarray(50), true], [message(3, { final: false }), false],
    [control(PING, Buffer.alloc(0), "server"), false], [message(3, { opcode: 0 }), true]] as const) {
    frames.read(bytes);
    assert.equal(frames.between, between);
  }
});
