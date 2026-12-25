import * as library from "@formulajs/formulajs";
import FormulaParser from "fast-formula-parser";

export type Value = string | number | boolean | null;
export interface RawCell {
  value: Value;
  /** Only while the file holds no result for it, as in a workbook that a script wrote. */
  formula?: string;
  style?: number;
}
export interface RawSheet {
  title: string;
  cells: (RawCell | undefined)[][];
}

const { FormulaError } = FormulaParser;

const same = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;

/** The library has every common function but this one. Only its exact match is here. */
function XLOOKUP(wanted: unknown, keys: unknown[][], results: unknown[][], missing?: unknown, mode: unknown = 0): unknown {
  if (mode) throw new Error("Not an exact match");
  const at = keys.flat().findIndex(key => same(key, wanted));
  if (at >= 0) return results.flat()[at];
  if (missing === undefined || missing === null) throw new FormulaError("#N/A");
  return missing;
}

function more(known: Set<string>) {
  return Object.fromEntries(Object.entries({ ...library, XLOOKUP }).filter(([name, fn]) => typeof fn === "function" && !known.has(name)).map(([name, fn]) => [
    name,
    (...args: { value: unknown }[]) => {
      const result: unknown = (fn as (...values: unknown[]) => unknown)(...args.map(arg => arg.value));
      if (result instanceof Error) throw new FormulaError(result.message);
      return result;
    },
  ]));
}

/** Works out the formulas that the file has no result for. One that cannot be worked out shows as it was written. */
export function calculate(sheets: RawSheet[]): void {
  const tables = new Map(sheets.map(sheet => [sheet.title, sheet.cells]));
  const working = new Set<RawCell>();
  const unknown = new Set<RawCell>();
  const parser = new FormulaParser({
    functions: more(new Set(new FormulaParser().supportedFunctions())),
    onCell: ({ sheet, row, col }) => read(sheet, row, col),
    onRange: ({ sheet, from, to }) => {
      const cells = tables.get(sheet) ?? [];
      const last = Math.min(to.row, cells.length);
      const right = Math.min(to.col, Math.max(from.col, ...cells.slice(from.row - 1, last).map(row => row?.length ?? 0)));
      return Array.from({ length: Math.max(1, last - from.row + 1) }, (_, r) => Array.from({ length: right - from.col + 1 }, (_, c) => read(sheet, from.row + r, from.col + c)));
    },
  });

  function read(sheet: string, row: number, col: number): Value {
    const cell = tables.get(sheet)?.[row - 1]?.[col - 1];
    if (!cell) return null;
    if (working.has(cell)) throw new Error("Circular reference");
    solve(cell, { sheet, row, col });
    if (unknown.has(cell)) throw new Error("Unknown value");
    return cell.value;
  }

  function solve(cell: RawCell, position: { sheet: string; row: number; col: number }) {
    const { formula } = cell;
    if (formula === undefined) return;
    working.add(cell);
    try {
      const parsed = parser.parse(formula.replace(/_xlfn\.(_xlws\.)?/g, ""), position);
      const result: unknown = Array.isArray(parsed) ? parsed.flat()[0] : parsed;
      if (result instanceof FormulaError && !/^#(DIV\/0!|N\/A|NUM!|VALUE!|REF!|NULL!)$/.test(result.name)) throw result;
      cell.value = typeof result === "number" || typeof result === "boolean" ? result : String(result ?? "");
    } catch {
      cell.value = "=" + formula;
      unknown.add(cell);
    }
    working.delete(cell);
    delete cell.formula;
  }

  for (const { title, cells } of sheets) {
    cells.forEach((row, r) => row?.forEach((cell, c) => cell && solve(cell, { sheet: title, row: r + 1, col: c + 1 })));
  }
}
