import Papa from "papaparse";
import { useMemo } from "react";
import { Grid, type GridCell } from "./Grid";

const NUMBER = /^[-+(]?\s*(?:NT\$|US\$|[$€£¥])?\s*[-+]?\d[\d,]*(?:\.\d+)?\s*%?\)?$/;

export default function TablePreview({ text, separator }: { text: string; separator: string }) {
  const { header, rows } = useMemo(() => {
    const [header = [], ...body] = Papa.parse<string[]>(text, { delimiter: separator, skipEmptyLines: true }).data;
    const numeric = header.map((_, j) => {
      const filled = body.slice(0, 200).map(row => row[j]?.trim()).filter(Boolean);
      return filled.length > 0 && filled.every(value => NUMBER.test(value!));
    });
    const rows = body.map(row => row.map((text, j): GridCell => numeric[j] ? { text, style: { textAlign: "right", fontVariantNumeric: "tabular-nums" } } : { text }));
    return { header, rows };
  }, [text, separator]);
  return <Grid header={header} rows={rows} firstRow={2} />;
}
