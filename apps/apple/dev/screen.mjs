// A bot's screen for the Apple apps: a page in a headless Chromium stands for the desktop, encoded and sent as a real
// machine does it (services/box/src/desktop/video.c). It needs ffmpeg, and the Chromium that Playwright keeps.
import { spawn } from "node:child_process";
import { globSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SCREEN_INSTALLING, SCREEN_PAIRED, SCREEN_READY, SCREEN_SIZE, screenDevice, screenText } from "../../../services/chat/src/wire.ts";
import { FENCE, FROM_DEVICE, Messages, deviceMessage } from "../../../services/box/src/desktop/rfb.ts";

const page = new URL("desk.html", import.meta.url).href;
const [H264, DESKTOP_SIZE] = [50, -223];
const NAMED = { 0xff08: "Backspace", 0xff09: "Tab", 0xff0d: "Enter", 0xff1b: "Escape", 0xff51: "ArrowLeft", 0xff52: "ArrowUp", 0xff53: "ArrowRight", 0xff54: "ArrowDown", 0xffff: "Delete" };
const CODES = { Backspace: 8, Tab: 9, Enter: 13, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46 };
const HELD = { 0xffe1: 8, 0xffe3: 2, 0xffe7: 4, 0xffe9: 1 };

let desk;
/** One for all looks, so that what was typed is still there at the next. */
const theDesk = () => (desk ??= open());

async function open() {
  const [chromium] = globSync(join(homedir(), "Library/Caches/ms-playwright/chromium_headless_shell-*/*/*headless*shell")).toSorted().toReversed();
  if (!chromium) throw new Error("This backend has no Chromium. npx playwright install chromium-headless-shell brings one.");
  const browser = spawn(chromium, ["--remote-debugging-port=0", `--user-data-dir=${mkdtempSync(join(tmpdir(), "bucky-desk-"))}`, "--hide-scrollbars", page], { stdio: ["ignore", "ignore", "pipe"] });
  process.once("exit", () => browser.kill());
  const address = await new Promise((found) => {
    let said = "";
    browser.stderr.on("data", (text) => {
      const at = /ws:\/\/\S+/.exec((said += text));
      if (at) found(at[0]);
    });
  });
  const { targetInfos } = await once(address, "Target.getTargets");
  const socket = new WebSocket(address.replace(/browser\/.*/, `page/${targetInfos.find(({ type }) => type === "page").targetId}`));
  await new Promise((ready) => socket.addEventListener("open", ready));
  let count = 0;
  const call = (method, params = {}) => socket.send(JSON.stringify({ id: ++count, method, params }));
  const made = { call, onPicture() {} };
  socket.addEventListener("message", ({ data }) => {
    const { method, params } = JSON.parse(data);
    if (method !== "Page.screencastFrame") return;
    call("Page.screencastFrameAck", { sessionId: params.sessionId });
    made.onPicture(Buffer.from(params.data, "base64"));
  });
  call("Page.enable");
  return made;
}

async function once(address, method) {
  const socket = new WebSocket(address);
  await new Promise((ready) => socket.addEventListener("open", ready));
  socket.send(JSON.stringify({ id: 1, method }));
  const { result } = await new Promise((answer) => socket.addEventListener("message", ({ data }) => answer(JSON.parse(data))));
  socket.close();
  return result;
}

export async function showScreen(origin, token, ticket, how) {
  const made = await theDesk();
  const { call } = made;
  const socket = new WebSocket(`${origin.replace(/^http/, "ws")}/v1/box/screen/${ticket}`, { headers: { authorization: `Bearer ${token}` } });
  socket.binaryType = "arraybuffer";
  const greeting = [12, 1, 1];
  const messages = new Messages((bytes) => greeting[0] ?? deviceMessage(bytes));
  let size = SCREEN_SIZE;
  let encoder = null;
  let buttons = 0;
  let held = 0;
  const send = (bytes) => socket.readyState === WebSocket.OPEN && socket.send(bytes);

  function encode() {
    encoder?.end();
    const { width, height, scale } = size;
    call("Page.stopScreencast");
    call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false });
    encoder = new Encoder(width * scale, height * scale, (update) => send(Buffer.concat([update, FENCE])));
    made.onPicture = (picture) => encoder.take(picture);
    call("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: width * scale, maxHeight: height * scale });
  }
  function hear(message) {
    const step = greeting.length;
    if (greeting.shift() !== undefined) {
      if (step === 3) return send(Buffer.from([1, 1]));
      return send(step === 2 ? Buffer.alloc(4) : began(size));
    }
    if (message[0] === FROM_DEVICE.encodings) encode();
    if (message[0] === FROM_DEVICE.pointer) point(message[1], message.readUInt16BE(2) / size.scale, message.readUInt16BE(4) / size.scale);
    if (message[0] === FROM_DEVICE.key) press(message[1] === 1, message.readUInt32BE(4));
  }
  function point(mask, x, y) {
    const [was, turned] = [buttons, mask & 0x78 & ~buttons];
    buttons = mask;
    if (turned) return call("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: turned & 0x40 ? 60 : turned & 0x20 ? -60 : 0, deltaY: turned & 0x10 ? 60 : turned & 8 ? -60 : 0 });
    const type = (mask & 1) === (was & 1) ? "mouseMoved" : mask & 1 ? "mousePressed" : "mouseReleased";
    call("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !(mask & 1) ? "none" : "left", buttons: mask & 1, clickCount: type === "mouseMoved" ? 0 : 1 });
  }
  function press(down, sym) {
    if (HELD[sym]) return void (held = down ? held | HELD[sym] : held & ~HELD[sym]);
    const key = NAMED[sym] ?? String.fromCodePoint(sym);
    const text = key === "Enter" ? "\r" : NAMED[sym] || held & 6 ? undefined : key;
    const commands = held & 2 && key.toLowerCase() === "a" ? ["selectAll"] : undefined;
    call("Input.dispatchKeyEvent", { type: down ? "keyDown" : "keyUp", key, text: down ? text : undefined, modifiers: held, windowsVirtualKeyCode: CODES[key] ?? (/^[a-z0-9]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0), commands });
  }

  let ready = false;
  socket.addEventListener("message", ({ data }) => {
    if (data === SCREEN_PAIRED) {
      ready = true;
      if (how === "setup") send(SCREEN_INSTALLING);
      if (how === "waits") send(JSON.stringify({ waits: "netflix.com" }));
      if (how === "idle") setTimeout(() => socket.close(1000, "idle"), 2500);
      if (how === "fail") return socket.close(4000, "The desktop did not start: no space left on the disk.");
      return void setTimeout(() => {
        send(SCREEN_READY);
        send(Buffer.from("RFB 003.008\n"));
      }, how === "setup" ? 3000 : 0);
    }
    if (typeof data !== "string") {
      for (const message of messages.from(Buffer.from(data))) hear(message);
      return;
    }
    const text = screenText(data);
    if (text !== null) call("Input.insertText", { text });
    const device = screenDevice(data);
    if (!device) return;
    size = device;
    if (ready && encoder) encode();
  });
  socket.addEventListener("close", () => {
    encoder?.end();
    call("Page.stopScreencast");
  });
}

/** What a display says of itself: its size, its pixels, and its name. */
function began({ width, height, scale }) {
  const name = Buffer.from("desk");
  const head = Buffer.alloc(24);
  head.writeUInt16BE(width * scale, 0);
  head.writeUInt16BE(height * scale, 2);
  Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0]).copy(head, 4);
  head.writeUInt32BE(name.length, 20);
  return Buffer.concat([head, name]);
}

const AGAIN_MS = 25;
/** So many more pictures push one through ffmpeg. */
const PUSHES = 3;

class Encoder {
  fresh = true;
  held = Buffer.alloc(0);

  constructor(width, height, picture) {
    Object.assign(this, { width, height, picture });
    const options = "-loglevel error -fflags nobuffer -flags low_delay -probesize 32 -analyzeduration 0 -f image2pipe -framerate 60 -c:v mjpeg -i pipe:0 -c:v libx264 -preset ultrafast -tune zerolatency -crf 24 -g 100000 -x264-params slices=4 -pix_fmt yuvj420p -bsf:v h264_metadata=aud=insert -flush_packets 1 -f h264 pipe:1";
    this.ffmpeg = spawn("ffmpeg", options.split(" "), { stdio: ["pipe", "pipe", "inherit"] });
    this.ffmpeg.stdin.on("error", () => {});
    this.ffmpeg.stdout.on("data", (bytes) => this.cut(bytes));
  }

  take(picture) {
    clearInterval(this.pushing);
    this.ffmpeg.stdin.write(picture);
    let left = PUSHES;
    this.pushing = setInterval(() => (left-- > 0 ? this.ffmpeg.stdin.write(picture) : clearInterval(this.pushing)), AGAIN_MS);
  }

  /** A picture is there once the mark of the next one is. */
  cut(bytes) {
    this.held = Buffer.concat([this.held, bytes]);
    const mark = Buffer.from([0, 0, 0, 1, 9]);
    for (let next; (next = this.held.indexOf(mark, mark.length)) > 0; ) {
      this.show(this.held.subarray(0, next));
      this.held = this.held.subarray(next);
    }
  }

  show(data) {
    const rect = (encoding) => {
      const head = Buffer.alloc(12);
      head.writeUInt16BE(this.width, 4);
      head.writeUInt16BE(this.height, 6);
      head.writeInt32BE(encoding, 8);
      return head;
    };
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.writeUInt32BE(this.fresh ? 1 : 0, 4);
    this.picture(Buffer.concat([Buffer.from([0, 0, 0, this.fresh ? 2 : 1]), ...(this.fresh ? [rect(DESKTOP_SIZE)] : []), rect(H264), head, data]));
    this.fresh = false;
  }

  end() {
    clearInterval(this.pushing);
    this.ffmpeg.stdin.end();
    this.ffmpeg.stdout.removeAllListeners("data");
  }
}
