import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Attachments, FilePreviews } from "../src/FilePreview";
import TablePreview from "../src/TablePreview";

it("leaves previewable content unloaded until opened, but for the start of a film, and lets every file be saved", () => {
  const items = ["movie.mp4", "page.html", "archive.zip"].map(name => ({ name, key: "files/a/" + name, mime: "application/octet-stream", size: 42 }));
  const html = renderToStaticMarkup(createElement(FilePreviews, { children: createElement(Attachments, { items }) }));
  expect(html).toContain('aria-label="Preview movie.mp4"');
  expect(html).toContain('aria-label="Preview page.html"');
  expect(html).toContain('download="page.html"');
  expect(html).toMatch(/<video[^>]*preload="metadata"/);
  expect(html).not.toMatch(/<iframe|<dialog/);
  expect(html).toContain('download="archive.zip"');
});

it("shows quoted delimiters, line breaks and markup as cell text", () => {
  const text = 'origin,code\n"Taipei, Taiwan","<script>\nline two"';
  const html = renderToStaticMarkup(createElement(TablePreview, { text, separator: "," }));
  expect(html).toContain("Taipei, Taiwan");
  expect(html).toContain("&lt;script&gt;\nline two");
  expect(html).not.toContain("<script>");
});

it("keeps the first line of a table as its header and lines numbers up", () => {
  const html = renderToStaticMarkup(createElement(TablePreview, { text: "city,total\nTaipei,\"1,200.50\"\nTokyo,98%", separator: "," }));
  expect(html).toMatch(/<th scope="col"[^>]*>total<\/th>/);
  expect(html).toMatch(/<td style="text-align:right[^>]*><div[^>]*>1,200.50/);
  expect(html).toMatch(/<td class[^>]*><div[^>]*>Taipei/);
});
