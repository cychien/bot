import { expect, it } from "vitest";
import { calculate, type RawCell, type RawSheet } from "../src/formulas";
import { place } from "../src/workbook";

const cell = (content: string | number): RawCell => typeof content === "string" && content.startsWith("=") ? { value: null, formula: content.slice(1) } : { value: content };
const sheet = (title: string, rows: (string | number)[][]): RawSheet => ({ title, cells: rows.map(row => row.map(cell)) });
const costs = () => sheet("Costs", [["Item", "Cost"], ["Design", 4000], ["Build", 12000], ["Launch", 3500.5]]);

it.each([
  ["SUM(Costs!B2:B4)", 19500.5],
  ["SUM(Costs!B:B)", 19500.5],
  ["MAX(Costs!B2:B4)-MIN(Costs!B2:B4)", 8499.5],
  ["COUNTA(Costs!A2:A4)", 3],
  ["SUMIFS(Costs!B2:B4,Costs!A2:A4,\"Build\")", 12000],
  ["VLOOKUP(\"Launch\",Costs!A2:B4,2,FALSE)", 3500.5],
  ["IF(Costs!B3>5000,\"over\",\"under\")", "over"],
  ["_xlfn.XLOOKUP(\"design\",Costs!A2:A4,Costs!B2:B4)", 4000],
  ["_xlfn.XLOOKUP(\"Rent\",Costs!A2:A4,Costs!B2:B4,\"none\")", "none"],
  ["XLOOKUP(\"Rent\",Costs!A2:A4,Costs!B2:B4)", "#N/A"],
  ["Costs!B2/0", "#DIV/0!"],
])("works out %s, which a script left without a result", (formula, expected) => {
  const total = sheet("Total", [["=" + formula]]);
  calculate([total, costs()]);
  expect(total.cells[0]![0]!.value).toBe(expected);
});

it("works out a formula that rests on formulas below it and on other sheets", () => {
  const chain = sheet("Chain", [["=A2*2"], ["=A3+1"], ["=Costs!B2"]]);
  calculate([chain, costs()]);
  expect(chain.cells.map(row => row[0]!.value)).toEqual([8002, 4001, 4000]);
});

it("shows what it cannot work out as written, and never a wrong number in its place", () => {
  const broken = sheet("Broken", [["=NOSUCH(1)", "=SUM(A1:A1)+1"], ["=B2", "=A2"]]);
  calculate([broken]);
  expect(broken.cells.flat().map(c => c!.value)).toEqual(["=NOSUCH(1)", "=SUM(A1:A1)+1", "=B2", "=A2"]);
});

it("finds the cell that a reference names", () => {
  expect([place("A1"), place("$BC$12"), place("Z3")]).toEqual([{ row: 0, col: 0 }, { row: 11, col: 54 }, { row: 2, col: 25 }]);
});
