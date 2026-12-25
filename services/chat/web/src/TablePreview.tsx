import Papa from "papaparse";
import { useMemo } from "react";

export const MAX_ROWS = 500;
export const MAX_COLUMNS = 64;

export function Grid({ rows }: { rows: string[][] }) {
  const width = Math.min(MAX_COLUMNS, Math.max(...rows.map(row => row.length)));
  const clipped = rows.length > MAX_ROWS || rows.some(row => row.length > MAX_COLUMNS);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {clipped && <p className="m-0 px-4 py-2 text-13 text-ink-2">Showing the first {Math.min(MAX_ROWS, rows.length)} rows and {width} columns</p>}
      <div className="min-h-0 flex-1 overflow-auto overscroll-contain select-text">
        <table className="w-full border-separate border-spacing-0 text-left text-13">
          <tbody>
            {rows.slice(0, MAX_ROWS).map((row, i) => (
              <tr key={i} className="hover:bg-canvas">
                <th scope="row" className="sticky left-0 w-8 bg-subtle px-2 text-right text-12 font-normal text-ink-3">{i + 1}</th>
                {Array.from({ length: width }, (_, j) => (
                  <td key={j} className="min-w-24 border-0 border-r border-b border-solid border-line px-3 py-2 align-top">
                    <div className="max-w-96 whitespace-pre-wrap wrap-anywhere">{row[j]}</div>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function TablePreview({ text, separator }: { text: string; separator: string }) {
  const rows = useMemo(() => Papa.parse<string[]>(text, { delimiter: separator, preview: MAX_ROWS + 1, skipEmptyLines: true }).data, [text, separator]);
  return <Grid rows={rows} />;
}
