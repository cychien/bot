import { describe, expect, it } from "vitest";
import { ConversationScroll } from "../web/src/conversationScroll";

const box = (scrollTop: number, scrollHeight = 1000) => ({ scrollTop, scrollHeight, clientHeight: 400 });

describe("following chat output", () => {
  it("pauses even for a short upward scroll and waits for the actual bottom", () => {
    const scroll = new ConversationScroll();
    scroll.measure(box(600));
    scroll.scrolled(box(576));
    expect(scroll.following).toBe(false);
    scroll.measure(box(576, 1400));
    scroll.scrolled(box(980, 1400));
    expect(scroll.following).toBe(false);
    scroll.scrolled(box(999.5, 1400));
    expect(scroll.following).toBe(true);
  });

  it("keeps following when more text arrives before the previous scroll event", () => {
    const scroll = new ConversationScroll();
    scroll.measure(box(600));
    scroll.scrolled(box(600, 1200));
    expect(scroll.following).toBe(true);
    scroll.scrolled(box(500, 1200));
    expect(scroll.following).toBe(false);
    scroll.scrolled(box(800, 1224));
    expect(scroll.following).toBe(true);
  });

  it("ignores overscroll and follows a reply whose height shrinks", () => {
    const scroll = new ConversationScroll();
    scroll.measure(box(600));
    scroll.scrolled(box(660));
    scroll.scrolled(box(600, 1050));
    expect(scroll.following).toBe(true);
    scroll.scrolled(box(300, 700));
    expect(scroll.following).toBe(true);
  });

  it("keeps following when Safari goes back to where the end was before the box got shorter, and soon pauses for the owner again", () => {
    const at = (scrollTop: number, scrollHeight: number, clientHeight: number) => ({ scrollTop, scrollHeight, clientHeight });
    const scroll = new ConversationScroll();
    scroll.measure(at(3101, 3355, 254), 0);
    scroll.measure(at(3037, 3264, 227), 10_000);
    scroll.scrolled(at(3010, 3264, 227), 10_005);
    expect(scroll.following).toBe(true);
    scroll.measure(at(3063, 3290, 227), 10_020);
    scroll.scrolled(at(3036, 3297, 227), 10_035);
    expect(scroll.following).toBe(true);
    scroll.measure(at(3070, 3297, 227), 10_036);
    scroll.scrolled(at(3043, 3297, 227), 11_000);
    expect(scroll.following).toBe(false);
  });
});
