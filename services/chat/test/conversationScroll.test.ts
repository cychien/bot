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
});
