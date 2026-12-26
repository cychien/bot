import { renderAsync } from "docx-preview";
import { unzipSync } from "fflate";
import { useLayoutEffect, useRef } from "react";
import { Loading, type PreviewProps, useFile } from "./previewFile";
import { READING_WIDTH, Stage } from "./Stage";

const MAX_UNPACKED = 200 * 1024 * 1024;

function unpackedSize(bytes: Uint8Array): number {
  let size = 0;
  unzipSync(bytes, { filter: entry => { size += entry.originalSize; return false; } });
  return size;
}

/** Word draws its bullets with codes that only its own symbol fonts know. */
const SYMBOLS = new Map([["\uf0a7", "▪"], ["\uf0a8", "◻"], ["\uf0d8", "➢"], ["\uf0fc", "✓"], ["\uf0fb", "✗"], ["\uf076", "❖"], ["\uf0e0", "→"], ["\uf0e8", "➔"], ["\uf0fe", "☑"]]);
const readable = (text: string) => text.replace(/[\uf000-\uf0ff]/g, code => SYMBOLS.get(code) ?? "•");

/** The font that a document names, then one like it for a device that has no such font. */
function withFallback(font: string): string {
  if (/courier|consolas|mono|menlo/i.test(font)) return `${font}, var(--font-mono)`;
  if (/cambria|times|georgia|garamond|palatino|book|(?<!sans[ -]?)serif|mincho|song|ming|明|宋/i.test(font)) return `${font}, "Times New Roman", "Songti TC", serif`;
  return `${font}, var(--font-sans)`;
}

/** The document in a page of its own style. Its links come from the file, so only those that open a site or a mail stay. */
async function render(bytes: Uint8Array<ArrayBuffer>): Promise<HTMLElement> {
  if (unpackedSize(bytes) > MAX_UNPACKED) throw new Error("Too large");
  const body = document.createElement("div");
  await renderAsync(bytes, body, undefined, { ignoreFonts: true, ignoreLastRenderedPageBreak: false, renderAltChunks: false, useBase64URL: true });
  for (const link of body.querySelectorAll("a")) {
    if (/^(https?|mailto):/i.test(link.getAttribute("href") ?? "")) Object.assign(link, { target: "_blank", rel: "noreferrer" });
    else link.removeAttribute("href");
  }
  for (const style of body.querySelectorAll("style")) {
    style.textContent = readable(style.textContent).replace(/(font-family:|HAnsi-font:)\s*([^;,}]+?)\s*(?=[;}])/g, (_, property: string, font: string) => `${property} ${font.startsWith("var(") ? font : withFallback(font)}`);
  }
  for (const el of body.querySelectorAll<HTMLElement>("[style*='font-family']")) {
    if (!el.style.fontFamily.includes(",")) el.style.fontFamily = withFallback(el.style.fontFamily);
    if (!el.childElementCount) el.textContent = readable(el.textContent);
  }
  return body;
}

const PAGE = `
  :host { display: block; }
  .docx-wrapper { display: block; padding: 0; background: none; }
  .docx-wrapper > section.docx { box-sizing: border-box; margin: 0 auto 20px; background: white; color: black; font-family: var(--docx-minorHAnsi-font, inherit); hyphens: manual; overflow-wrap: anywhere; box-shadow: var(--shadow-card); }
  .docx-wrapper > section.docx:last-of-type { margin-bottom: 0; }
  :host([data-reflow]) section.docx { width: auto !important; min-height: 0 !important; padding: 28px 20px !important; }
  img, svg { max-width: 100%; }
  :host([data-reflow]) :is(div, img) { max-width: 100%; height: auto !important; }
`;

export default function DocumentPreview({ file, fail }: PreviewProps) {
  const body = useFile(file, render, () => fail("Couldn’t open this document. It may be damaged or password protected."));
  return body ? <Stage pages={1}>{({ width, zoom }) => <Paper body={body} width={width} zoom={zoom} />}</Stage> : <Loading />;
}

const PHONE = 520;

/** On a phone the text flows to the screen's width, because a whole page shrunk to it cannot be read. */
function Paper({ body, width, zoom }: { body: HTMLElement; width: number; zoom: number }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = host.current!.shadowRoot ?? host.current!.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = PAGE;
    root.replaceChildren(body, style);
  }, [body]);
  const reflow = width < PHONE;
  const page = pageWidth(body);
  return <div ref={host} data-page data-reflow={reflow || undefined} className="select-text" style={reflow ? { width: width / zoom, zoom } : { width: page, zoom: Math.min(READING_WIDTH, width) / page * zoom }} />;
}

function pageWidth(body: HTMLElement): number {
  const points = Array.from(body.querySelectorAll<HTMLElement>("section.docx"), page => parseFloat(page.style.width)).filter(Boolean);
  return Math.max(...points, 595) * 96 / 72;
}
