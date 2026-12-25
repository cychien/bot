import { ArrowLeft01Icon, ArrowRight01Icon, MinusSignIcon, PlusIcon } from "@hugeicons/core-free-icons";
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from "pdfjs-dist";
import worker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { useEffect, useRef, useState } from "react";
import { IconButton } from "./ui/button";
import { Spinner } from "./ui/spinner";

GlobalWorkerOptions.workerSrc = worker;

export default function PdfPreview({ url, fail }: { url: string; fail: (error: string) => void }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const task = getDocument({ url, useWasm: false });
    void task.promise.then(setPdf, () => {
      if (!task.destroyed) fail("Couldn’t open this PDF. It may be damaged or password protected.");
    });
    return () => { void task.destroy(); };
  }, [url, fail]);

  useEffect(() => {
    const target = canvas.current;
    if (!target || !pdf) return;
    let drawId = 0;
    let task: RenderTask | undefined;
    async function draw(doc: PDFDocumentProxy, surface: HTMLCanvasElement, id: number) {
      const sheet = await doc.getPage(page);
      if (id !== drawId) return;
      const original = sheet.getViewport({ scale: 1 });
      const width = Math.min(1200, Math.max(1, surface.parentElement!.clientWidth - 32)) * zoom;
      const scale = Math.min(width * devicePixelRatio / original.width, Math.sqrt(12_000_000 / original.width / original.height));
      const viewport = sheet.getViewport({ scale });
      surface.width = viewport.width;
      surface.height = viewport.height;
      surface.style.width = width + "px";
      task = sheet.render({ canvas: surface, viewport });
      await task.promise;
    }
    const observer = new ResizeObserver(() => {
      task?.cancel();
      const id = ++drawId;
      void draw(pdf, target, id).catch(() => {
        if (id === drawId) fail("Couldn’t render this PDF page.");
      });
    });
    observer.observe(target.parentElement!);
    return () => { drawId++; observer.disconnect(); task?.cancel(); };
  }, [pdf, page, zoom, fail]);
  if (!pdf) return <div className="m-auto"><Spinner size={24} /></div>;
  return (
    <>
      <div className="flex shrink-0 items-center justify-center gap-2 py-2 text-13 text-ink-2">
        <IconButton icon={ArrowLeft01Icon} label="Previous page" onClick={() => setPage(page - 1)} disabled={page === 1} />
        {page} / {pdf.numPages}
        <IconButton icon={ArrowRight01Icon} label="Next page" onClick={() => setPage(page + 1)} disabled={page === pdf.numPages} />
        <IconButton icon={MinusSignIcon} label="Zoom out" onClick={() => setZoom(zoom - 0.25)} disabled={zoom <= 0.5} />
        {zoom * 100}%
        <IconButton icon={PlusIcon} label="Zoom in" onClick={() => setZoom(zoom + 0.25)} disabled={zoom >= 3} />
      </div>
      <div key={page} className="min-h-0 flex-1 overflow-auto overscroll-contain bg-subtle p-4">
        <canvas ref={canvas} aria-label={`Page ${page}`} className="mx-auto block bg-white shadow-tile" />
      </div>
    </>
  );
}
