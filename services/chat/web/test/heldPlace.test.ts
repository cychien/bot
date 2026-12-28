import { expect, it } from "vitest";
import { HeldPlace } from "../src/heldPlace";

const VIEW = { top: 50, height: 600 };

interface Row { height: number; within?: number[]; fleeting?: boolean }

const sum = (heights: number[]) => heights.reduce((a, b) => a + b, 0);

/** A chat of rows, some with blocks in them, which scrolls as a browser does: never past its end. */
function chat(...given: (number | Row)[]) {
  const rows: Row[] = given.map((row) => (typeof row === "number" ? { height: row } : row));
  let scrollTop = 0;
  const above = (row: Row) => sum(rows.slice(0, rows.indexOf(row)).map(({ height }) => height));
  const element = (top: () => number, height: () => number, more = {}) => ({
    isConnected: true, children: [], hasAttribute: () => false, getBoundingClientRect: () => ({ top: top(), bottom: top() + height() }), ...more,
  });
  const elementOf = (row: Row) => {
    const top = () => VIEW.top + above(row) - scrollTop;
    const children = row.within?.map((_, i) => element(() => top() + sum(row.within!.slice(0, i)), () => row.within![i]!)) ?? [];
    return element(top, () => row.height, { children, hasAttribute: (name: string) => name === "data-fleeting" && !!row.fleeting });
  };
  const drawn = new Map<Row, object>();
  const draw = (row: Row) => drawn.get(row) ?? drawn.set(row, elementOf(row)).get(row)!;
  const end = () => sum(rows.map(({ height }) => height));
  const box = {
    firstElementChild: { get children() { return rows.map(draw); } },
    clientWidth: 390, clientHeight: VIEW.height,
    get scrollHeight() { return end(); },
    get scrollTop() { return scrollTop; },
    set scrollTop(to: number) { scrollTop = Math.max(0, Math.min(to, end() - VIEW.height)); },
    getBoundingClientRect: () => ({ top: VIEW.top, bottom: VIEW.top + VIEW.height }),
  };
  const place = new HeldPlace();
  const el = box as unknown as HTMLElement;
  let now = 0;
  place.take(el);
  return {
    box, place, rows,
    /** The owner scrolls, and the glide is over `ago` ms before the next layout. */
    scroll(to: number, ago = 1000) { box.scrollTop = to; place.scrolled(el, now); now += ago; },
    /** A new layout. The browser cuts the scroll at the new end first, and tells of every scroll a frame later. */
    layOut(width: number, heights = rows.map(({ height }) => height)) {
      box.clientWidth = width;
      heights.forEach((height, i) => { rows[i]!.height = height; });
      box.scrollTop = scrollTop;
      place.restore(el, now);
      now += 16;
      place.scrolled(el, now);
    },
    topOf: (row: Row) => above(row) - scrollTop,
  };
}

it("puts what was on screen back where it was, though a passing layout had cut the scroll short", () => {
  const { scroll, layOut, topOf, rows } = chat(1000, 1000, 1000, 1000);
  scroll(2900);
  layOut(592, [300, 300, 300, 650]);
  expect(topOf(rows[3]!)).toBe(100);
  layOut(844, [500, 500, 500, 700]);
  expect(topOf(rows[3]!)).toBe(100);
  layOut(390, [1000, 1000, 1000, 1000]);
  expect(topOf(rows[3]!)).toBe(100);
});

it("comes back even when only the end of the chat had grown shorter", () => {
  const { scroll, layOut, topOf, rows } = chat(500, 1200);
  scroll(480);
  layOut(844, [500, 300]);
  expect(topOf(rows[1]!)).toBe(300);
  layOut(390, [500, 1200]);
  expect(topOf(rows[1]!)).toBe(20);
});

it("holds a block inside a long row that began above the screen", () => {
  const { scroll, layOut, rows, box } = chat({ height: 2000, within: [900, 500, 600] }, 1000);
  scroll(1300);
  rows[0]!.within = [1200, 500, 600];
  layOut(390, [2300, 1000]);
  expect(box.scrollTop).toBe(1600);
});

it("holds a block that fills the whole screen, and brings it back exactly", () => {
  const { scroll, layOut, topOf, rows } = chat(300, { height: 2000, within: [1900, 100] }, 900);
  scroll(900);
  rows[1]!.within = [900, 100];
  layOut(844, [200, 1000, 400]);
  expect(topOf(rows[1]!)).toBe(-600);
  rows[1]!.within = [1900, 100];
  layOut(390, [300, 2000, 900]);
  expect(topOf(rows[1]!)).toBe(-600);
});

it.each([["rests there", 1000], ["still glides", 16]])("keeps the place when earlier messages come in at the start while the owner %s", (_, ago) => {
  const { scroll, layOut, topOf, rows } = chat({ height: 20, fleeting: true }, 500, 500, 500);
  const first = rows[1]!;
  scroll(300);
  scroll(0, ago);
  rows.splice(1, 0, { height: 800 });
  layOut(390);
  expect(topOf(first)).toBe(20);
});

it("lets a glide go on when a picture above gets its size, and holds the place again after it", () => {
  const { scroll, layOut, box, topOf, rows } = chat(500, 500, 500, 500);
  scroll(900, 16);
  layOut(390, [640, 500, 500, 500]);
  expect(box.scrollTop).toBe(900);
  scroll(890);
  layOut(390, [780, 500, 500, 500]);
  expect(topOf(rows[2]!)).toBe(250);
});

it("puts the place back when the phone is turned during a glide", () => {
  const { scroll, layOut, topOf, rows } = chat(500, 500, 500, 500);
  scroll(900, 16);
  layOut(844, [300, 300, 300, 700]);
  expect(topOf(rows[2]!)).toBe(100);
});

it("follows the owner's own scroll, also one made in the moment in which an answer grew below", () => {
  const { scroll, layOut, box, rows, topOf } = chat(500, 500, 500, 500);
  scroll(900);
  rows[3]!.height = 520;
  scroll(300);
  layOut(390);
  expect(box.scrollTop).toBe(300);
  layOut(390, [600, 500, 500, 520]);
  expect(topOf(rows[1]!)).toBe(200);
});

it("leaves the scroll alone once released", () => {
  const { scroll, layOut, place, box } = chat(1000, 1000, 1000);
  scroll(900);
  place.release();
  layOut(390, [1200, 1000, 1000]);
  expect(box.scrollTop).toBe(900);
});
