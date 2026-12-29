import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import RichText from "../src/RichText";

const html = (children: string, props: { file?: boolean; growing?: boolean } = {}) => renderToStaticMarkup(createElement(RichText, { children, ...props }));
const EVENT = "📅 日期：1/17（日）14:00\n📍 地點：板橋教室\n💰 學費：**1,000 元**\n現場繳交";

describe("the lines of a text", () => {
  it("stay as a bot wrote them", () => {
    expect(html("Best regards,\nSam")).toBe("<p>Best regards,<br/>\nSam</p>");
    expect(html(EVENT)).toBe("<p>📅 日期：1/17（日）14:00<br/>\n📍 地點：板橋教室<br/>\n💰 學費：<strong>1,000 元</strong><br/>\n現場繳交</p>");
    expect(html("- Studio\n  12 Elm Street")).toContain("Studio<br/>\n12 Elm Street");
  });

  it("are joined in a document, which may be wrapped at a width", () => {
    expect(html("A sentence that goes\non here.", { file: true })).toBe("<p>A sentence that goes\non here.</p>");
  });

  it("come in word by word while they are written, each word known by its place", () => {
    const words = [...html(EVENT, { growing: true }).matchAll(/data-word="(\d+)"[^>]*>([^<]+)/g)].map(([, at, word]) => [Number(at), word!] as const);
    expect(words.map(([, word]) => word.trim())).toEqual(expect.arrayContaining(["日期：", "地點：", "學費：", "現場"]));
    for (const [at, word] of words) expect(EVENT.slice(at, at + word.length), word).toBe(word);
  });
});

describe("Markdown in Chinese text", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("is bold when punctuation ends the bold words and a word follows at once", () => {
    vi.stubGlobal("location", { origin: "https://bucky.example" });
    expect(html("**人數：**6 人")).toBe("<p><strong>人數：</strong>6 人</p>");
    expect(html("主題是**「我們家」**，今年第一次")).toBe("<p>主題是<strong>「我們家」</strong>，今年第一次</p>");
    expect(html("**官網：**https://a.example/b。")).toMatch(/^<p><strong>官網：<\/strong><a href="https:\/\/a.example\/b"[^>]*>https:\/\/a.example\/b<\/a>。<\/p>$/);
  });

  it("strikes words out only between two tildes on each side", () => {
    expect(html("費用 NT$1,000~1,500，時間 10:00~12:00")).toBe("<p>費用 NT$1,000~1,500，時間 10:00~12:00</p>");
    expect(html("~~舊價 500~~ 400")).toBe("<p><del>舊價 500</del> 400</p>");
  });
});

describe("a line of bold words", () => {
  it("is the title of a section, with the space of one", () => {
    expect(html("Two nights.\n\n**住宿**\n\n- Studio")).toContain('<p>Two nights.</p>\n<p class="title"><strong>住宿</strong></p>');
    expect(html("**住宿** 公園66")).toBe("<p><strong>住宿</strong> 公園66</p>");
  });
});

describe("what is written with hyphens", () => {
  const whole = (text: string) => [...html(text).matchAll(/<span class="whitespace-nowrap">([^<]*)<\/span>/g)].map(([, inside]) => inside);

  it("stays on one line when it is a date, a range or a number", () => {
    expect(html("| 日期 |\n|---|\n| 2026-11-19 |")).toContain('<td><span class="whitespace-nowrap">2026-11-19</span></td>');
    expect(whole("上課日2026-11-19到2026-12-03，14:00–16:00，電話 02-2555-0100，單號 **INV-2026-001**。")).toEqual(["2026-11-19", "2026-12-03", "14:00–16:00", "02-2555-0100", "INV-2026-001"]);
  });

  it("may break when it is words, an address of a page or long", () => {
    expect(whole("A step-by-step guide - see notes-2026-11-19-weekly-review or `2026-11-19`.")).toEqual([]);
    vi.stubGlobal("location", { origin: "https://bucky.example" });
    expect(whole("https://a.example/2026-11-19/b and me-1@a.example")).toEqual([]);
    vi.unstubAllGlobals();
  });
});
