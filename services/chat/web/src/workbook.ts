import { unzipSync } from "fflate";
import type { CSSProperties } from "react";
import { format } from "ssf";
import type { GridCell } from "./Grid";
import type { RawCell, RawSheet } from "./formulas";

export interface WorkbookSheet {
  title: string;
  rows: GridCell[][];
  widths: (number | undefined)[];
  /** It has charts or pictures, which a grid cannot show. */
  drawings: boolean;
}

interface Style {
  css: CSSProperties;
  code: string | number;
}

const MAX_UNPACKED = 40 * 1024 * 1024;
const PARTS = /^xl\/(workbook\.xml|styles\.xml|sharedStrings\.xml|_rels\/workbook\.xml\.rels|theme\/theme1\.xml|worksheets\/[^/]+\.xml)$/;

const all = (root: Document | Element, tag: string) => Array.from(root.getElementsByTagNameNS("*", tag));
const child = (root: Element | undefined, tag: string) => root && Array.from(root.children).find(el => el.localName === tag);
const children = (root: Element | undefined, tag: string) => root ? Array.from(root.children).filter(el => el.localName === tag) : [];
const words = (node: Element) => all(node, "t").filter(t => t.parentElement?.localName !== "rPh").map(t => t.textContent).join("");
const on = (el: Element | undefined) => !!el && !/^(0|false|none)$/.test(el.getAttribute("val") ?? "1");

function unpack(bytes: Uint8Array) {
  let size = 0;
  const entries = unzipSync(bytes, {
    filter: ({ name, originalSize }) => {
      if (!PARTS.test(name)) return false;
      size += originalSize;
      if (size > MAX_UNPACKED) throw new Error("Too large");
      return true;
    },
  });
  return (path: string): Document | undefined => {
    const data = entries[path];
    if (!data) return;
    const parsed = new DOMParser().parseFromString(new TextDecoder().decode(data), "application/xml");
    if (parsed.querySelector("parsererror")) throw new Error(`${path} is not XML`);
    return parsed;
  };
}

/** Where a reference such as `BC12` points, counted from 0. */
export function place(ref: string): { row: number; col: number } {
  const [, letters = "", digits = ""] = /^\$?([A-Z]*)\$?(\d*)/.exec(ref) ?? [];
  return { row: Number(digits) - 1, col: Array.from(letters).reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1 };
}

const THEME_ORDER = ["lt1", "dk1", "lt2", "dk2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"];

function palette(theme: Document | undefined): string[] {
  const scheme = theme && all(theme, "clrScheme")[0];
  return THEME_ORDER.map(name => {
    const color = child(scheme, name)?.firstElementChild;
    return color?.getAttribute("lastClr") ?? color?.getAttribute("val") ?? "";
  });
}

function colorOf(el: Element | undefined, theme: string[]): string | undefined {
  if (!el) return;
  const hex = el.getAttribute("rgb")?.slice(-6) ?? theme[Number(el.getAttribute("theme") ?? NaN)];
  if (!hex || !/^[0-9a-f]{6}$/i.test(hex)) return;
  const tint = Number(el.getAttribute("tint") ?? 0);
  const part = (at: number) => {
    const value = parseInt(hex.slice(at, at + 2), 16);
    return Math.round(tint < 0 ? value * (1 + tint) : value + (255 - value) * tint);
  };
  return `rgb(${part(0)} ${part(2)} ${part(4)})`;
}

function stylesOf(sheet: Document | undefined, theme: string[]): Style[] {
  const root = sheet?.documentElement;
  const codes = new Map(children(child(root, "numFmts"), "numFmt").map(el => [el.getAttribute("numFmtId"), el.getAttribute("formatCode") ?? "General"]));
  const fonts = children(child(root, "fonts"), "font").map((font): CSSProperties => {
    const color = colorOf(child(font, "color"), theme);
    const lines = [on(child(font, "u")) && "underline", on(child(font, "strike")) && "line-through"].filter(Boolean).join(" ");
    return {
      ...(on(child(font, "b")) && { fontWeight: 600 }),
      ...(on(child(font, "i")) && { fontStyle: "italic" }),
      ...(lines && { textDecoration: lines }),
      ...(color && color !== "rgb(0 0 0)" && { color }),
    };
  });
  const fills = children(child(root, "fills"), "fill").map((fill): CSSProperties => {
    const pattern = child(fill, "patternFill");
    const color = pattern?.getAttribute("patternType") === "solid" ? colorOf(child(pattern, "fgColor"), theme) : undefined;
    return color ? { backgroundColor: color } : {};
  });
  return children(child(root, "cellXfs"), "xf").map(xf => {
    const id = xf.getAttribute("numFmtId");
    const align = child(xf, "alignment")?.getAttribute("horizontal");
    return {
      css: {
        ...fonts[Number(xf.getAttribute("fontId"))],
        ...fills[Number(xf.getAttribute("fillId"))],
        ...((align === "left" || align === "center" || align === "right") && { textAlign: align }),
      },
      code: codes.get(id) ?? Number(id ?? 0),
    };
  });
}

function cellOf(el: Element, strings: string[]): RawCell {
  const style = Number(el.getAttribute("s") ?? 0);
  const text = child(el, "v")?.textContent ?? "";
  const formula = child(el, "f")?.textContent;
  if (!text && formula) return { value: null, formula, style };
  switch (el.getAttribute("t")) {
    case "s": return { value: strings[Number(text)] ?? "", style };
    case "inlineStr": return { value: words(el), style };
    case "b": return { value: text === "1", style };
    case "str": case "e": case "d": return { value: text, style };
    default: return { value: text === "" ? null : Number(text), style };
  }
}

function cellsOf(sheet: Document, strings: string[]): RawSheet["cells"] {
  const rows: RawSheet["cells"] = [];
  let next = 0;
  for (const row of all(sheet, "row")) {
    const at = Number(row.getAttribute("r") ?? next + 1) - 1;
    const cells: RawSheet["cells"][number] = [];
    for (const el of children(row, "c")) {
      const ref = el.getAttribute("r");
      cells[ref ? place(ref).col : cells.length] = cellOf(el, strings);
    }
    rows[at] = cells;
    next = at + 1;
  }
  return Array.from(rows, row => Array.from(row ?? []));
}

function shown({ value, style = 0 }: RawCell, styles: Style[], date1904: boolean): GridCell {
  const { css, code } = styles[style] ?? { css: {}, code: 0 };
  if (value === null) return { text: "", style: css };
  if (typeof value === "boolean") return { text: value ? "TRUE" : "FALSE", style: { textAlign: "center", ...css } };
  const number = typeof value === "number";
  let text = String(value);
  try {
    text = format(code, value, { date1904 });
  } catch {
    // A format code that no one can read leaves the value as it is.
  }
  return { text: text.trim(), style: number ? { textAlign: "right", fontVariantNumeric: "tabular-nums", ...css } : css };
}

function filled(cell: GridCell): boolean {
  return !!cell.text || !!cell.style?.backgroundColor;
}

function gridOf(cells: RawSheet["cells"], merges: string[], styles: Style[], date1904: boolean): GridCell[][] {
  const rows = cells.map(row => Array.from(row, (cell): GridCell => cell ? shown(cell, styles, date1904) : { text: "" }));
  while (rows.length && !rows.at(-1)!.some(filled)) rows.pop();
  const width = Math.max(0, ...rows.map(row => row.findLastIndex(filled) + 1));
  for (const row of rows) {
    row.length = Math.min(row.length, width);
    while (row.length < width) row.push({ text: "" });
  }
  for (const merge of merges) {
    const [from, to] = merge.split(":").map(place);
    const first = from && rows[from.row]?.[from.col];
    if (!first || !to) continue;
    const bottom = Math.min(to.row, rows.length - 1);
    const right = Math.min(to.col, width - 1);
    for (let r = from.row; r <= bottom; r++) for (let c = from.col; c <= right; c++) rows[r]![c]!.covered = true;
    Object.assign(first, { covered: false, rowSpan: bottom - from.row + 1, colSpan: right - from.col + 1 });
  }
  return rows;
}

function widthsOf(sheet: Document): (number | undefined)[] {
  const widths: (number | undefined)[] = [];
  for (const col of all(sheet, "col")) {
    const width = Number(col.getAttribute("width"));
    const last = Math.min(Number(col.getAttribute("max")), 1024);
    if (width) for (let i = Number(col.getAttribute("min")); i <= last; i++) widths[i - 1] = Math.round(width * 7 + 5);
  }
  return widths;
}

export async function readWorkbook(bytes: Uint8Array): Promise<WorkbookSheet[]> {
  const part = unpack(bytes);
  const workbook = part("xl/workbook.xml");
  const rels = part("xl/_rels/workbook.xml.rels");
  if (!workbook || !rels) throw new Error("Not a workbook");
  const targets = new Map(all(rels, "Relationship").map(rel => [rel.getAttribute("Id"), rel.getAttribute("Target") ?? ""]));
  const strings = all(part("xl/sharedStrings.xml") ?? new Document(), "si").map(words);
  const styles = stylesOf(part("xl/styles.xml"), palette(part("xl/theme/theme1.xml")));
  const date1904 = /^(1|true)$/.test(all(workbook, "workbookPr")[0]?.getAttribute("date1904") ?? "");

  const sheets = all(workbook, "sheet").flatMap(el => {
    const id = Array.from(el.attributes).find(attr => attr.localName === "id" && attr.prefix)?.value ?? null;
    const target = targets.get(id) ?? "";
    const source = part(target.startsWith("/") ? target.slice(1) : `xl/${target}`);
    return source ? [{ title: el.getAttribute("name") ?? "Sheet", hidden: el.hasAttribute("state") && el.getAttribute("state") !== "visible", source, cells: cellsOf(source, strings) }] : [];
  });
  if (sheets.some(({ cells }) => cells.some(row => row.some(cell => cell?.formula !== undefined)))) {
    const { calculate } = await import("./formulas");
    calculate(sheets);
  }
  return sheets.filter(sheet => !sheet.hidden).map(({ title, source, cells }) => ({
    title,
    rows: gridOf(cells, all(source, "mergeCell").map(el => el.getAttribute("ref") ?? ""), styles, date1904),
    widths: widthsOf(source),
    drawings: all(source, "drawing").length > 0,
  }));
}
