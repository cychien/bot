import { describe, expect, it } from "vitest";
import { type Box, likeness } from "../src/previewMotion";

const box = (x: number, y: number, width: number, height: number): Box => ({ x, y, width, height });

/** Where the edges of what is left of a surface at `at` come to lie on screen. */
function drawn(at: Box, { x, y, scale, clipPath }: ReturnType<typeof likeness>): Box {
  const [top, right, bottom, left] = clipPath.match(/-?[\d.]+px/g)!.map(parseFloat) as [number, number, number, number];
  return box(at.x + x + left * scale, at.y + y + top * scale, (at.width - left - right) * scale, (at.height - top - bottom) * scale);
}

function expectBox(actual: Box, wanted: Box) {
  for (const side of ["x", "y", "width", "height"] as const) expect(actual[side], side).toBeCloseTo(wanted[side], 0);
}

const corners = [16, 16, 16, 6];

describe("likeness", () => {
  it("lays a picture over its thumbnail, whatever their shapes, and shows its middle", () => {
    const at = box(100, 60, 1000, 750);
    const thumb = box(300, 500, 320, 180);
    const like = likeness(at, at, thumb, { seen: thumb, radii: corners, fromTop: false });
    expectBox(drawn(at, like), thumb);
    expect(like.scale).toBeCloseTo(0.32);
    expect(at.y + like.y + 375 * like.scale).toBeCloseTo(590);
  });

  it("shows the top of a page in its card, with the card's own corners", () => {
    const at = box(56, 52, 1168, 784);
    const card = box(430, 700, 320, 60);
    const like = likeness(at, at, card, { seen: card, radii: corners, fromTop: true });
    expectBox(drawn(at, like), card);
    expect(at.y + like.y).toBeCloseTo(card.y);
    const round = like.clipPath.split("round ")[1]!.match(/[\d.]+/g)!.map(Number);
    round.forEach((radius, i) => expect(radius * like.scale).toBeCloseTo(corners[i]!, 0));
  });

  it("leaves out what the chat has scrolled away", () => {
    const at = box(100, 60, 1000, 750);
    const thumb = box(300, -100, 280, 210);
    const seen = box(300, 40, 280, 70);
    expectBox(drawn(at, likeness(at, at, thumb, { seen, radii: corners, fromTop: false })), seen);
  });

  it("goes by the pages of a file and not by the empty desk around them", () => {
    const desk = box(0, 0, 1280, 860);
    const page = box(180, 52, 920, 808);
    const card = box(430, 700, 320, 60);
    const like = likeness(desk, page, card, { seen: card, radii: corners, fromTop: true });
    expectBox(drawn(desk, like), card);
    expect(like.scale).toBeCloseTo(320 / 920);
  });
});
