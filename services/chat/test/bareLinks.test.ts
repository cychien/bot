import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { describe, expect, test } from "vitest";
import { bareLinks } from "../web/src/bareLinks";

const html = (children: string) => renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm, bareLinks], children }));
const links = (children: string) => [...html(children).matchAll(/<a href="([^"]*)">([^<]*)<\/a>/g)].map(([, href, text]) => [decodeURI(href!), text]);

describe("bare links in Chinese text", () => {
  test("end where the sentence goes on", () => {
    const url = "https://zh.wikipedia.org/wiki/台北101";
    for (const [before, after] of [["網址是 ", "。你的原網址少了一個點，所以我改用了正確的。"], ["（", "）是官方頁面"], ["「", "」"], ["看 ", "，或直接問我"], ["“", "”"]]) {
      expect(html(before + url + after), after).toBe(`<p>${before}<a href="${encodeURI(url)}">${url}</a>${after}</p>`);
    }
  });

  test("leave the formatting around them alone", () => {
    expect(html("**https://a.example/b**。後面是**重點**")).toBe('<p><strong><a href="https://a.example/b">https://a.example/b</a></strong>。後面是<strong>重點</strong></p>');
  });

  test("are told apart when only punctuation is between them", () => {
    expect(links("https://a.example/b、https://c.example/d。www.e.example/f，完")).toEqual([
      ["https://a.example/b", "https://a.example/b"],
      ["https://c.example/d", "https://c.example/d"],
      ["http://www.e.example/f", "http://www.e.example/f"],
    ]);
    expect(links("官網：www.a.example，信箱 me@www.b.example，")).toEqual([
      ["http://www.a.example", "http://www.a.example"],
      ["mailto:me@www.b.example", "me@www.b.example"],
    ]);
  });

  test("keep the punctuation that belongs to them", () => {
    expect(links("見 https://zh.wikipedia.org/wiki/雨果_(消歧义)。")).toEqual([["https://zh.wikipedia.org/wiki/雨果_(消歧义)", "https://zh.wikipedia.org/wiki/雨果_(消歧义)"]]);
    expect(links("(見 https://a.example/b)。")).toEqual([["https://a.example/b", "https://a.example/b"]]);
    expect(links("https://github.com/a/b/blob/main/__init__.py，第 3 行")).toEqual([["https://github.com/a/b/blob/main/__init__.py", "https://github.com/a/b/blob/main/__init__.py"]]);
  });

  test("written as links or code stay as they are", () => {
    expect(links("[說明](https://a.example/b。c)")).toEqual([["https://a.example/b。c", "說明"]]);
    expect(links("[https://a.example/b。](https://a.example/b)")).toEqual([["https://a.example/b", "https://a.example/b。"]]);
    expect(html("`https://a.example/b。c`")).toBe("<p><code>https://a.example/b。c</code></p>");
    expect(html("```\nhttps://a.example/b。c\n```")).toBe("<pre><code>https://a.example/b。c\n</code></pre>");
    expect(html("見 https://a.example/b\n\n`https://a.example/b。`，https://a.example/c，好")).toBe(
      '<p>見 <a href="https://a.example/b">https://a.example/b</a></p>\n<p><code>https://a.example/b。</code>，<a href="https://a.example/c">https://a.example/c</a>，好</p>',
    );
  });
});
