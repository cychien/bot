import { type CSSProperties, useEffect, useRef, useState } from "react";
import { cx } from "./ui/cx";

export interface GridCell {
  text: string;
  style?: CSSProperties;
  rowSpan?: number;
  colSpan?: number;
  /** Under a merged cell that starts above or before it. */
  covered?: boolean;
}

const STEP = 300;
const MAX_COLUMNS = 100;
const EDGE = "sticky z-1 border-0 border-r border-b border-solid border-line bg-surface font-normal text-ink-3";

function letters(index: number): string {
  return (index >= 26 ? letters(Math.floor(index / 26) - 1) : "") + String.fromCharCode(65 + index % 26);
}

/** A table that adds rows as the reader reaches its end. Its top row is `header`, or the letters of a sheet's columns. */
export function Grid({ rows, header, widths = [], firstRow = 1 }: { rows: GridCell[][]; header?: string[] | undefined; widths?: (number | undefined)[]; firstRow?: number }) {
  const scroller = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const [limit, setLimit] = useState(STEP);
  const all = Math.max(header?.length ?? 0, ...rows.slice(0, 1000).map(row => row.length));
  const columns = Array.from({ length: Math.min(all, MAX_COLUMNS) }, (_, i) => i);
  const more = limit < rows.length;

  useEffect(() => {
    if (!more) return;
    const observer = new IntersectionObserver(entries => entries.at(-1)!.isIntersecting && setLimit(limit + STEP), { root: scroller.current, rootMargin: "1200px" });
    observer.observe(end.current!);
    return () => observer.disconnect();
  }, [more, limit]);

  return (
    <>
      <div ref={scroller} className="min-h-0 flex-1 overflow-auto overscroll-contain select-text">
        <table className="w-max border-separate border-spacing-0 text-left text-13 leading-[1.5]">
          <thead>
            <tr>
              <th aria-hidden className={cx(EDGE, "top-0 left-0 z-2 min-w-11")} />
              {columns.map(j => (
                <th key={j} scope="col" style={{ minWidth: widths[j] }} className={cx(EDGE, "top-0 min-w-16", header ? "px-3 py-2 font-semibold whitespace-nowrap text-ink" : "px-3 py-1 text-center text-12")}>
                  {header ? header[j] : letters(j)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, limit).map((row, i) => (
              <tr key={i} className="hover:bg-canvas">
                <th scope="row" className={cx(EDGE, "left-0 px-2.5 text-right text-12 tabular-nums select-none")}>{i + firstRow}</th>
                {columns.map(j => {
                  const cell = row[j];
                  if (cell?.covered) return null;
                  return (
                    <td key={j} rowSpan={cell?.rowSpan} colSpan={cell?.colSpan} style={cell?.style} className="border-0 border-r border-b border-solid border-line px-3 py-1.5 align-top">
                      <div className={cx("whitespace-pre-wrap wrap-anywhere", (cell?.colSpan ?? 1) === 1 && "max-w-96")}>{cell?.text}</div>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        <div ref={end} />
      </div>
      {all > MAX_COLUMNS && <p className="m-0 border-0 border-t border-solid border-line px-4 py-2 text-12 text-ink-2">Showing the first {MAX_COLUMNS} of {all} columns</p>}
    </>
  );
}
