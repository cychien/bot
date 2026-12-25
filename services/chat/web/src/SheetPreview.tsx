import { useState } from "react";
import { Grid } from "./Grid";
import { Loading, type PreviewProps, useFile } from "./previewFile";
import { Button } from "./ui/button";
import { readWorkbook } from "./workbook";

export default function SheetPreview({ file, fail }: PreviewProps) {
  const sheets = useFile(file, readWorkbook, () => fail("Couldn’t open this spreadsheet. It may be too large, damaged or password protected."));
  const [index, select] = useState(0);
  if (!sheets) return <Loading />;
  const sheet = sheets[index];
  return (
    <>
      {sheet?.rows.length ? <Grid key={index} rows={sheet.rows} widths={sheet.widths} /> : <p className="m-auto text-14 text-ink-3">This sheet is empty.</p>}
      {(sheets.length > 1 || sheet?.drawings) && (
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-0 border-t border-solid border-line bg-surface px-2 py-1.5">
          {sheets.length > 1 && sheets.map(({ title }, i) => <Button size="sm" key={i} onClick={() => select(i)} aria-pressed={index === i} variant={index === i ? "secondary" : "ghost"}>{title}</Button>)}
          {sheet?.drawings && <span className="ml-auto px-2 text-12 whitespace-nowrap text-ink-3">Charts and pictures are in the original file</span>}
        </div>
      )}
    </>
  );
}
