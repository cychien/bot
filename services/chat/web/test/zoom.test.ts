import { describe, expect, it } from "vitest";
import { closer, dragged, largest, pinched, rested, scaled, settled, type View, WHOLE } from "../src/zoom";

const screen = { width: 390, height: 800 };
/** A picture twice as wide as it is high, whole on that screen. */
const box = { x: 0, y: 302.5, width: 390, height: 195 };

/** Where on screen the part of the picture lies that is `across` and `down` of it from its corner. */
const at = (view: View, across: number, down: number) => ({ x: box.x + view.x + box.width * across * view.scale, y: box.y + view.y + box.height * down * view.scale });

function expectPoint(actual: { x: number; y: number }, wanted: { x: number; y: number }) {
  expect(actual.x).toBeCloseTo(wanted.x);
  expect(actual.y).toBeCloseTo(wanted.y);
}

describe("zoom", () => {
  it("keeps what is under the finger where it is", () => {
    const point = at(WHOLE, 0.25, 0.5);
    expectPoint(at(scaled(WHOLE, box, 3, point), 0.25, 0.5), point);
  });

  it("follows two fingers as they part and move", () => {
    const from = at(WHOLE, 0.5, 0.5);
    const to = { x: from.x + 30, y: from.y - 40 };
    const view = pinched(WHOLE, box, 8, 2, from, to);
    expect(view.scale).toBe(2);
    expectPoint(at(view, 0.5, 0.5), to);
  });

  it("gives way only a little past its limits, and goes back to them", () => {
    const middle = at(WHOLE, 0.5, 0.5);
    const small = pinched(WHOLE, box, 4, 0.5, middle, middle);
    expect(small.scale).toBeGreaterThan(0.7);
    expect(small.scale).toBeLessThan(1);
    expectPoint(rested(small, box, screen, 4, middle), WHOLE);
    const large = pinched(scaled(WHOLE, box, 4, middle), box, 4, 2, middle, middle);
    expect(large.scale).toBeLessThan(8);
    expect(rested(large, box, screen, 4, middle).scale).toBe(4);
  });

  it("leaves no gap beside a picture that is wider than the screen, and centers what is not", () => {
    const { x, y } = settled({ x: 50, y: 500, scale: 2 }, box, screen);
    expect(box.x + x).toBeCloseTo(0);
    expect(box.y + y).toBeCloseTo((800 - 390) / 2);
    expect(box.x + settled({ x: -9_000, y: 0, scale: 2 }, box, screen).x).toBeCloseTo(390 - 780);
  });

  it("follows a finger, but only in part once it is past its edge", () => {
    const view = settled({ x: -100, y: 0, scale: 2 }, box, screen);
    expect(dragged(view, box, screen, { x: -40, y: 0 }).x).toBeCloseTo(-140);
    const edge = settled({ x: 0, y: 0, scale: 2 }, box, screen);
    const past = dragged(edge, box, screen, { x: 50, y: 0 });
    expect(past.x - edge.x).toBeCloseTo(20);
    expect(dragged(past, box, screen, { x: -10, y: 0 }).x - past.x).toBeCloseTo(-10);
  });

  it("fills the screen with two taps, and goes on to where a large picture is sharp", () => {
    expect(closer(box, screen) * box.height).toBeCloseTo(800);
    expect(closer({ x: 0, y: 0, width: 390, height: 780 }, screen)).toBe(2.5);
    expect(largest({ x: 155, y: 0, width: 80, height: 800 }, screen, { width: 1000, height: 10_000 })).toBe(12.5);
  });
});
