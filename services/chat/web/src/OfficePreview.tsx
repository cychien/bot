import { unzipSync } from "fflate";
import { useEffect, useState } from "react";
import type { AttachmentRef } from "../../src/clientwire";
import { extension } from "../../src/fileTypes";
import { Grid, MAX_COLUMNS, MAX_ROWS } from "./TablePreview";
import { attachmentUrl } from "./uploads";
import { Button } from "./ui/button";
import { Spinner } from "./ui/spinner";

type Page = { title: string; rows: string[][] } | { title: string; paragraphs: string[] };
const elements = (root: Document | Element, tag: string) => Array.from(root.getElementsByTagNameNS("*", tag));
const words = (node: Element) => elements(node, "t").map(t => t.textContent).join("");

function cellValue(cell: Element, strings: string[]): string {
  const value = elements(cell, "v")[0]?.textContent;
  switch (cell.getAttribute("t")) {
    case "s": return strings[Number(value)] ?? "";
    case "inlineStr": return words(cell);
    case "b": return value === "1" ? "TRUE" : "FALSE";
    default: return value || elements(cell, "f")[0]?.textContent || "";
  }
}

function sheetRows(sheet: Document, strings: string[]) {
  const rows: string[][] = [];
  for (const row of elements(sheet, "row")) {
    const number = Number(row.getAttribute("r")) || rows.length + 1;
    if (number > MAX_ROWS) {
      rows.length = MAX_ROWS + 1;
      break;
    }
    const values: string[] = [];
    for (const cell of elements(row, "c")) {
      const letters = cell.getAttribute("r")?.match(/^[A-Z]+/)?.[0];
      const index = letters ? Array.from(letters).reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1 : values.length;
      values[Math.min(index, MAX_COLUMNS)] = cellValue(cell, strings);
    }
    rows[number - 1] = values;
  }
  return Array.from(rows, row => row ?? []);
}

function relatedParts(xml: (path: string) => Document, folder: string, file: string, tag: string) {
  const rels = elements(xml(`${folder}/_rels/${file}.xml.rels`), "Relationship");
  const paths = new Map(rels.map(rel => [rel.getAttribute("Id"), rel.getAttribute("Target")]));
  return elements(xml(`${folder}/${file}.xml`), tag).map(item => {
    const target = paths.get(item.getAttribute("r:id"));
    if (!target) throw new Error();
    return { path: target.startsWith("/") ? target.slice(1) : folder + "/" + target, name: item.getAttribute("name") };
  });
}

function pages(bytes: Uint8Array, format: string): Page[] {
  let remaining = 12 * 1024 * 1024;
  const entries = unzipSync(bytes, {
    filter: ({ name, originalSize, size, compression }) => {
      if (!/^(word\/document\.xml|ppt\/(presentation\.xml|_rels\/presentation\.xml\.rels|slides\/slide\d+\.xml)|xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/sheet\d+\.xml))$/.test(name)) return false;
      remaining -= compression === 0 ? size : originalSize;
      if (remaining < 0) throw new Error();
      return true;
    },
  });
  const xml = (path: string) => {
    const data = entries[path];
    if (!data) throw new Error();
    const source = new TextDecoder().decode(data);
    if (source.includes("<!DOCTYPE")) throw new Error();
    const document = new DOMParser().parseFromString(source, "application/xml");
    if (document.querySelector("parsererror")) throw new Error();
    return document;
  };
  if (format === "xlsx") {
    const strings = entries["xl/sharedStrings.xml"] ? elements(xml("xl/sharedStrings.xml"), "si").map(words) : [];
    return relatedParts(xml, "xl", "workbook", "sheet").map(({ path, name }) => ({
      title: name || "Sheet", rows: sheetRows(xml(path), strings),
    }));
  }
  const files = format === "docx" ? [{ path: "word/document.xml" }] : relatedParts(xml, "ppt", "presentation", "sldId");
  return files.map(({ path }, index) => ({
    title: format === "docx" ? "Document" : `Slide ${index + 1}`,
    paragraphs: elements(xml(path), "p").map(words).filter(Boolean),
  }));
}

export default function OfficePreview({ file, fail }: { file: AttachmentRef; fail: (error: string) => void }) {
  const [parts, setParts] = useState<Page[]>();
  const [index, select] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const response = await fetch(attachmentUrl(file.key), { signal: controller.signal });
      if (!response.ok) throw new Error();
      const result = pages(new Uint8Array(await response.arrayBuffer()), extension(file.name));
      if (!result.length) throw new Error();
      setParts(result);
    }
    void load().catch(() => {
      if (!controller.signal.aborted) fail("Couldn’t read this document. It may be too large or password protected.");
    });
    return () => controller.abort();
  }, [file, fail]);
  const page = parts?.[index];
  if (!parts || !page) return <div className="m-auto"><Spinner size={24} /></div>;
  return (
    <>
      <p className="m-0 bg-canvas px-4 py-2 text-12 text-ink-2">{"rows" in page ? "Cell values" : "Text preview"} · Original formatting and images omitted</p>
      {parts.length > 1 && (
        <div className="flex shrink-0 gap-1 overflow-x-auto border-0 border-b border-solid border-line p-2">
          {parts.map(({ title }, i) => <Button size="sm" key={i} onClick={() => select(i)} aria-pressed={index === i} variant={index === i ? "secondary" : "ghost"}>{title}</Button>)}
        </div>
      )}
      {"rows" in page ? <Grid key={index} rows={page.rows} /> : (
        <div key={index} className="min-h-0 flex-1 overflow-auto p-6">
          <article className="reply">{page.paragraphs.length ? page.paragraphs.map((text, i) => i === 0 ? <h2 key={i}>{text}</h2> : <p key={i}>{text}</p>) : "No text on this page."}</article>
        </div>
      )}
    </>
  );
}
