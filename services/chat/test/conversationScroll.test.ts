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

  describe("on a phone, where Safari may tell of an end that has passed", () => {
    const at = (scrollTop: number, scrollHeight: number, clientHeight: number) => ({ scrollTop, scrollHeight, clientHeight });

    it("keeps following when the end that is told of was that of a longer view", () => {
      const scroll = new ConversationScroll(true);
      scroll.measure(at(3101, 3355, 254), 0);
      scroll.measure(at(3037, 3264, 227), 10_000);
      scroll.scrolled(at(3010, 3264, 227), 10_005);
      expect(scroll.following).toBe(true);
      scroll.measure(at(3063, 3290, 227), 10_020);
      scroll.scrolled(at(3036, 3297, 227), 10_315);
      expect(scroll.following).toBe(true);
    });

    it("keeps following when it was that of an answer still a line shorter", () => {
      const scroll = new ConversationScroll(true);
      scroll.measure(at(5214, 5441, 227), 0);
      scroll.measure(at(5216, 5443, 227), 10_000);
      scroll.scrolled(at(5214, 5443, 227), 10_016);
      expect(scroll.following).toBe(true);
    });

    it("pauses at once when a finger pulls the chat back while an answer grows", () => {
      const scroll = new ConversationScroll(true);
      for (let i = 0; i < 60; i++) scroll.measure(at(5000 + 2 * i, 5600 + 2 * i, 600), 10_000 + 16 * i);
      scroll.pulledBack(10_950);
      scroll.scrolled(at(5115, 5718, 600), 10_960);
      expect(scroll.following).toBe(false);
    });

    it("pauses without a finger once the chat goes further up than any of these ends, as with VoiceOver", () => {
      const scroll = new ConversationScroll(true);
      for (let i = 0; i < 60; i++) scroll.measure(at(5000 + 2 * i, 5600 + 2 * i, 600), 10_000 + 16 * i);
      scroll.scrolled(at(5060, 5718, 600), 10_960);
      expect(scroll.following).toBe(true);
      scroll.scrolled(at(4900, 5718, 600), 10_976);
      expect(scroll.following).toBe(false);
    });
  });
});
