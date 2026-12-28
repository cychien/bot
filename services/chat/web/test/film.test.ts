import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { Film } from "../src/Film";

const FRAME = "data:image/jpeg;base64,frame";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X)";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";

function shownOn(userAgent: string, autoPlay = true): string {
  vi.stubGlobal("navigator", { userAgent });
  return renderToStaticMarkup(createElement(Film, {
    src: "/film.mp4", name: "film.mp4", still: { size: { width: 1920, height: 1080 }, frame: FRAME },
    standing: true, autoPlay, onStand: () => () => {}, onError: () => {},
  }));
}

afterEach(() => { vi.unstubAllGlobals(); });

it("lays the still over a film on an iPhone, whose player would not fit it to a turned screen from a poster", () => {
  const html = shownOn(IPHONE);
  expect(html).not.toContain("poster=");
  expect(html).toMatch(new RegExp(`</video><img src="${FRAME}"`));
});

it("gives a film that plays in the page the still as its poster", () => {
  const html = shownOn(MAC);
  expect(html).toContain(`poster="${FRAME}"`);
  expect(html).not.toContain("<img");
});

it("shows on an iPhone that a film is loading, or that it waits for a press", () => {
  expect(shownOn(IPHONE)).toMatch(/role="status" aria-label="Loading film.mp4"/);
  expect(shownOn(IPHONE)).not.toContain("<button");
  expect(shownOn(IPHONE, false)).toContain('aria-label="Play film.mp4"');
  expect(shownOn(IPHONE, false)).not.toContain('role="status"');
});
