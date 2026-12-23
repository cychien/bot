import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { ENCODING, FENCE, ask, encodingsOf, setEncodings } from "../src/desktop/rfb.ts";
import { type Encoded, KBITS, Video } from "../src/desktop/video.ts";

const GREETING = Buffer.from("RFB 003.008\n\x01\x01");
const DEVICE = [1, ENCODING.h264, 7, -260, ENCODING.raw, ENCODING.screens, -309, ENCODING.fence, -313, ENCODING.cursor];
const WHOLE = ask(1280, 800, "now");
const ANSWER = Buffer.from([248, 0, 0, 0, 0, 0, 0, 1, 0]);
const PICTURE = (bytes = 40) => Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 5, 0, 3, 32, 0, 0, 0, ENCODING.h264]), Buffer.alloc(bytes)]);

function update(...rects: { width: number; height: number; encoding: number; body: Buffer }[]): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt16BE(rects.length, 2);
  return Buffer.concat([head, ...rects.flatMap(({ width, height, encoding, body }) => {
    const rect = Buffer.alloc(12);
    rect.writeUInt16BE(width, 4);
    rect.writeUInt16BE(height, 6);
    rect.writeInt32BE(encoding, 8);
    return [rect, body];
  })]);
}
const CURSOR = update({ width: 10, height: 3, encoding: ENCODING.cursor, body: Buffer.alloc(10 * 3 * 4 + 2 * 3, 7) });
const LIGHTS = update({ width: 0, height: 0, encoding: ENCODING.lights, body: Buffer.from([1]) });
const SCREENS = update({ width: 1280, height: 800, encoding: ENCODING.screens, body: Buffer.concat([Buffer.from([1, 0, 0, 0]), Buffer.alloc(16)]) });

describe("Video", () => {
  let now: number;
  let encoder: (Encoded & { granted: number; held: number; limits: number[]; ended_: boolean }) | null;
  let has: boolean;
  let decodes: boolean;
  let toDevice: Buffer[];
  let toDisplay: Buffer[];
  let touches: number;
  let video: Video;

  beforeEach(() => {
    now = 1_000;
    encoder = null;
    has = true;
    decodes = true;
    toDevice = [];
    toDisplay = [];
    touches = 0;
    video = watched();
  });

  const watched = () =>
    new Video({
      toDevice: (bytes) => bytes.length > 0 && toDevice.push(Buffer.from(bytes)),
      toDisplay: (bytes) => toDisplay.push(Buffer.from(bytes)),
      touched: () => touches++,
      decodes: () => decodes,
      encode: (on) => {
        if (!has) return null;
        const made = { ...on, granted: 0, held: 0, limits: [] as number[], ended_: false };
        encoder = made;
        return { next: () => made.granted++, held: () => made.held++, limit: (kbits) => made.limits.push(kbits), end: () => (made.ended_ = true) };
      },
      now: () => now,
    });

  const start = () => {
    video.fromDevice(GREETING);
    video.fromDevice(setEncodings(DEVICE));
    video.fromDevice(WHOLE);
  };
  const sent = (list: Buffer[]) => Buffer.concat(list).toString("hex");

  test("sends the encoder's pictures and asks the display for no more than what is no picture", () => {
    start();
    assert.equal(sent([toDisplay[0]!]), GREETING.subarray(0, 12).toString("hex"));
    const [encodings, asked, ...more] = toDisplay.slice(3);
    assert.deepEqual(encodingsOf(encodings!), [ENCODING.raw, ENCODING.screens, ENCODING.cursor, ENCODING.leastWork]);
    assert.deepEqual(asked, ask(1, 1, "now"));
    assert.deepEqual(more, []);
    assert.equal(encoder!.granted, 1);
    encoder!.picture(PICTURE());
    assert.equal(sent(toDevice), sent([FENCE, PICTURE(), FENCE]));
    toDisplay = [];
    video.fromDevice(WHOLE);
    video.fromDevice(ANSWER);
    video.fromDevice(ANSWER);
    assert.deepEqual(toDisplay, []);
  });

  test("tells the encoder that the device moves the pointer, now and then", () => {
    start();
    const pointer = Buffer.from([5, 0, 0, 10, 0, 10]);
    for (let i = 0; i < 100; i++) {
      now += 10;
      video.fromDevice(pointer);
    }
    assert.equal(encoder!.held, 2);
  });

  test("leaves everything as it was for a device that cannot decode, and on a machine without the encoder", () => {
    for (const [able, machine] of [[false, true], [true, false]] as const) {
      decodes = able;
      has = machine;
      toDisplay = [];
      video = watched();
      start();
      video.fromDevice(ANSWER);
      assert.equal(sent(toDisplay), sent([GREETING, setEncodings(DEVICE), WHOLE, ANSWER]));
      const pixels = Buffer.from([0, 0, 0, 1, 9, 9]);
      video.fromDisplay(pixels);
      assert.deepEqual(toDevice.at(-1), pixels);
    }
  });

  test("puts no picture inside a message of the display, however it is cut", () => {
    start();
    const all = Buffer.concat([CURSOR, LIGHTS]);
    for (const cut of [1, 3, 11, 17, CURSOR.length - 1, CURSOR.length + 2, all.length - 1]) {
      toDevice = [];
      video.fromDisplay(all.subarray(0, cut));
      encoder!.picture(PICTURE());
      video.fromDevice(ANSWER);
      video.fromDisplay(all.subarray(cut));
      const got = sent(toDevice);
      const picture = sent([PICTURE(), FENCE]);
      assert.ok(got.includes(picture), `a picture when cut at ${cut}`);
      assert.equal(got.replace(picture, ""), sent([all]), `the display's own when cut at ${cut}`);
      const before = got.indexOf(picture) / 2;
      assert.ok([0, CURSOR.length, all.length].includes(before), `between messages when cut at ${cut}, not at ${before}`);
    }
  });

  test("asks for the next change after each update of the display", () => {
    start();
    toDisplay = [];
    video.fromDisplay(Buffer.concat([CURSOR, Buffer.from([2]), SCREENS]));
    assert.deepEqual(toDisplay, [ask(1, 1, "changed"), ask(1, 1, "changed")]);
  });

  test("keeps the owner's keys and pointer in order, and tells that they were used", () => {
    start();
    toDisplay = [];
    const key = Buffer.from([4, 1, 0, 0, 0, 0, 0, 97]);
    const pointer = Buffer.from([5, 0, 0, 10, 0, 10]);
    const all = Buffer.concat([key, WHOLE, pointer, ANSWER, key]);
    video.fromDevice(all.subarray(0, 13));
    video.fromDevice(all.subarray(13));
    assert.equal(sent(toDisplay), sent([key, pointer, key]));
    assert.equal(touches, 3);
  });

  /** A line with a device at its end, which answers `way` milliseconds after what was sent got through, and nothing
   * before `busyUntil`. */
  function line(way: number) {
    const answers: number[] = [];
    let free = 0;
    let used = 0;
    let busyUntil = 0;
    /** Shows pictures of `bytes`, or of the most they may be, as fast as they may go over a line of so many Mbit/s. */
    const send = (ms: number, mbits: number, bytes = Infinity) => {
      let pictures = 0;
      let behind = 0;
      for (const end = now + ms; now < end; now++) {
        for (const message of toDevice.splice(0)) {
          free = Math.max(free, now) + (message.length * 8) / 1000 / mbits;
          behind = Math.max(behind, free - now);
          answers.push(free + way);
        }
        while (answers.length > 0 && answers[0]! <= now && busyUntil <= now) {
          answers.shift();
          video.fromDevice(ANSWER);
        }
        if (now % 16 !== 0 || encoder!.granted <= used) continue;
        used++;
        pictures++;
        encoder!.picture(PICTURE(Math.min(bytes, (encoder!.limits.at(-1) ?? KBITS.first) * 125)));
      }
      return { pictures: (pictures * 1000) / ms, behind };
    };
    return Object.assign(send, { busy: (ms: number) => (busyUntil = now + ms) });
  }

  test("sends every picture over a long way that carries them", () => {
    start();
    const send = line(210);
    send(1_000, 40, 10_000);
    const { pictures } = send(2_000, 40, 10_000);
    assert.ok(pictures > 58, `${pictures} a second`);
  });

  test("sends fewer and smaller pictures over a slow line, and none of them late", () => {
    start();
    const send = line(210);
    send(4_000, 3);
    assert.ok(encoder!.limits.at(-1)! < KBITS.first / 2, `${encoder!.limits.at(-1)} kbit`);
    const { pictures, behind } = send(3_000, 3);
    assert.ok(pictures > 8, `${pictures} a second`);
    assert.ok(behind < 150, `${behind} ms behind`);
  });

  test("learns from a single large picture what a line carries", () => {
    for (const [way, mbits] of [[210, 10], [210, 4], [40, 4]] as const) {
      toDevice = [];
      video = watched();
      start();
      line(way)(1_000, mbits);
      const share = (mbits * 1000) / 40;
      const kbits = encoder!.limits.at(-1)!;
      assert.ok(kbits > share * 0.7 && kbits < share * 1.3, `${kbits} of ${share} kbit over ${mbits} Mbit/s and ${way} ms`);
    }
  });

  test("does not take a device that is busy for a moment for a slow line", () => {
    start();
    const send = line(210);
    send(3_000, 20);
    const before = encoder!.limits.at(-1)!;
    send.busy(350);
    send(1_000, 20);
    assert.ok(encoder!.limits.at(-1)! > before * 0.8, `${encoder!.limits.at(-1)} after ${before} kbit`);
  });

  test("sends less soon after the line got slower", () => {
    start();
    const send = line(210);
    send(3_000, 30);
    send(2_500, 3);
    const { behind } = send(1_000, 3);
    assert.ok(encoder!.limits.at(-1)! < 100, `${encoder!.limits.at(-1)} kbit`);
    assert.ok(behind < 150, `${behind} ms behind`);
  });

  test("lets pictures grow again once the line is fast", () => {
    start();
    const send = line(40);
    send(4_000, 3);
    send(6_000, 100);
    assert.ok(encoder!.limits.at(-1)! > KBITS.most * 0.75, `${encoder!.limits.at(-1)} kbit`);
  });

  test("keeps the display's new size to itself until a picture brings it", () => {
    start();
    toDevice = [];
    toDisplay = [];
    video.fromDisplay(Buffer.concat([SCREENS, CURSOR]));
    assert.equal(sent(toDevice), sent([CURSOR]));
    assert.deepEqual(toDisplay, [ask(1, 1, "changed"), ask(1, 1, "changed")]);
    encoder!.ended();
    assert.equal(sent(toDevice), sent([CURSOR, SCREENS]));

    video.fromDevice(setEncodings(DEVICE));
    toDevice = [];
    encoder!.ended();
    assert.equal(sent(toDevice), "");
  });

  test("goes back to the display's own pictures when the encoder ends", () => {
    start();
    video.fromDisplay(CURSOR.subarray(0, 20));
    encoder!.picture(PICTURE());
    toDevice = [];
    toDisplay = [];
    encoder!.ended();
    assert.equal(sent(toDevice), sent([CURSOR.subarray(0, 20)]).slice(0, 40));
    assert.equal(sent(toDisplay), sent([setEncodings(DEVICE), WHOLE]));
    video.fromDisplay(CURSOR.subarray(20));
    video.fromDevice(ask(1280, 800, "changed"));
    assert.deepEqual(toDisplay.at(-1), ask(1280, 800, "changed"));
    assert.deepEqual(toDevice.at(-1), CURSOR.subarray(20));
  });

  test("ends the encoder with the view", () => {
    start();
    video.end();
    assert.equal(encoder!.ended_, true);
    encoder!.ended();
    assert.equal(toDisplay.length, 5);
  });
});
