import { describe, expect, it } from "vitest";
import { Finger, type Move, fitting, typing } from "../web/src/screenMoves";

describe("the size of the bot's screen", () => {
  it("fills the space, no narrower than its pages can be read at", () => {
    expect(fitting({ width: 390, height: 702 }, true)).toEqual({ width: 500, height: 900 });
    expect(fitting({ width: 700, height: 800 }, false)).toEqual({ width: 1024, height: 1170 });
    expect(fitting({ width: 1400, height: 900 }, false)).toEqual({ width: 1400, height: 900 });
  });

  it("stays within what the machine takes, and waits for a space that has a size", () => {
    expect(fitting({ width: 1200, height: 90 }, false)).toEqual({ width: 1200, height: 320 });
    expect(fitting({ width: 200, height: 1900 }, true)).toEqual({ width: 500, height: 3840 });
    expect(fitting({ width: 0, height: 0 }, false)).toBeNull();
  });
});

describe("typing on the bot's screen", () => {
  it("presses keys for what has them, and hands over the rest as text", () => {
    expect(typing("Hi ~")).toEqual({ keys: [72, 105, 32, 126] });
    expect(typing("\r\n")).toEqual({ keys: [0xff0d] });
    expect(typing("你好")).toEqual({ text: "你好" });
    expect(typing("naïve")).toEqual({ text: "naïve" });
    expect(typing("a\r\nb")).toEqual({ text: "a\nb" });
    expect(typing("x".repeat(65))).toEqual({ text: "x".repeat(65) });
  });
});

describe("a finger on the bot's screen", () => {
  const start = { x: 100, y: 100 };
  const did = (moves: Move[]) => moves.map((m) => (m.do === "wheel" ? `wheel ${m.by}` : `${m.do} ${m.at.x},${m.at.y}`));

  it("clicks where it taps, though it drifts a little", () => {
    const finger = new Finger(start);
    expect(did(finger.to({ x: 104, y: 97 }))).toEqual([]);
    expect(did(finger.lift())).toEqual(["move 100,100", "down 100,100", "up 100,100"]);
  });

  it("scrolls the page along with it", () => {
    const finger = new Finger(start);
    expect(did(finger.to({ x: 103, y: 80 }))).toEqual(["wheel 20"]);
    expect(did(finger.to({ x: 160, y: 85 }))).toEqual(["wheel -5"]);
    expect(finger.hold()).toEqual([]);
    expect(finger.lift()).toEqual([]);
  });

  it("drags sideways, as a slider wants, and lets go where it lifts", () => {
    const finger = new Finger(start);
    expect(did(finger.to({ x: 115, y: 102 }))).toEqual(["move 100,100", "down 100,100", "move 115,102"]);
    expect(did(finger.to({ x: 180, y: 140 }))).toEqual(["move 180,140"]);
    expect(did(finger.lift())).toEqual(["up 180,140"]);
  });

  it("takes hold of what it stays on, to drag it any way", () => {
    const finger = new Finger(start);
    expect(did(finger.hold())).toEqual(["move 100,100", "down 100,100"]);
    expect(did(finger.to({ x: 100, y: 60 }))).toEqual(["move 100,60"]);
    expect(did(finger.lift())).toEqual(["up 100,60"]);
  });

  it("does nothing more once a second finger comes to zoom", () => {
    expect(new Finger(start).leave()).toEqual([]);
    const dragging = new Finger(start);
    dragging.hold();
    expect(did(dragging.leave())).toEqual(["up 100,100"]);
  });
});
