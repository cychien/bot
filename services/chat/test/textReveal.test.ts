import { describe, expect, it } from "vitest";
import { FADE_MS, STAGGER_MS, TextReveal, wordStarts } from "../web/src/textReveal";

describe("streaming word boundaries", () => {
  it("keeps combining marks, joined emoji and punctuation with their words", () => {
    const text = "Cafe\u0301, 🧑🏽‍💻 next!";
    expect(wordStarts(text, 0)).toEqual([0, text.indexOf("next")]);
    expect(wordStarts(text, 3)).toEqual([text.indexOf(","), text.indexOf("next")]);
    expect(wordStarts("🧑🏽‍💻", 1)).toEqual([]);
    expect(wordStarts("alpha beta", 3)).toEqual([6]);
  });

  it("finds words within a Chinese sentence without whitespace", () => {
    const text = "週六早上散步，沿途有好幾個休息區。";
    const starts = wordStarts(text, 0);
    expect(starts[0]).toBe(0);
    expect(starts.length).toBeGreaterThan(2);
    expect(starts).not.toContain(text.indexOf("，"));
  });
});

describe("streaming replies", () => {
  it("keeps the same fade when completing a word or mounting the saved message", () => {
    const reveal = new TextReveal();
    expect(reveal.schedule("Hel", [0], 0).get(0)).toBe(0);
    const next = reveal.schedule("Hello world", [0, 6], 100);
    expect([...next]).toEqual([[0, 0], [6, 100]]);
    expect(reveal.schedule("Hello world", [0, 6], 140)).toEqual(next);
    expect(reveal.schedule("Hello world", [0, 6], 100 + FADE_MS).size).toBe(0);
  });

  it("stays in order and caps the delay when bursts arrive in quick succession", () => {
    const reveal = new TextReveal();
    const text = "one two three four ";
    const first = [...reveal.schedule(text, wordStarts(text, 0), 0).values()];
    expect(first[0]).toBe(0);
    expect(first[1]).toBeGreaterThan(0);
    const more = text.repeat(20);
    const starts = [...reveal.schedule(more, wordStarts(more, 0), 10).values()];
    expect(starts.slice(0, first.length)).toEqual(first);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
    expect(starts.at(-1)).toBeLessThanOrEqual(10 + STAGGER_MS);
  });

  it("discards stale animations on replacement and resumes on new content", () => {
    const reveal = new TextReveal();
    reveal.schedule("Draft", [0], 0);
    expect(reveal.schedule("New", [0], 10).size).toBe(0);
    expect([...reveal.schedule("New text", [0, 4], 20)]).toEqual([[4, 20]]);
  });
});
