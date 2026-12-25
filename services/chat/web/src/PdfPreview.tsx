import { getDocument, GlobalWorkerOptions, type PDFPageProxy, RenderingCancelledException } from "pdfjs-dist";
import worker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { useEffect, useEffectEvent, useState } from "react";
import { attachmentUrl } from "./uploads";
import { isLarge } from "./preview";
import { Loading, type PreviewProps } from "./previewFile";
import { Pages, type Sheet } from "./Stage";

GlobalWorkerOptions.workerSrc = worker;

const MAX_PIXELS = 12_000_000;

function sheetOf(page: PDFPageProxy, failed: () => void): Sheet {
  const { width, height } = page.getViewport({ scale: 1 });
  return {
    width,
    height,
    draw(host, shown) {
      const viewport = page.getViewport({ scale: Math.min(shown * devicePixelRatio / width, Math.sqrt(MAX_PIXELS / width / height)) });
      const canvas = document.createElement("canvas");
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      canvas.className = "block size-full";
      const task = page.render({ canvas, viewport });
      task.promise.then(() => host.replaceChildren(canvas), error => {
        if (!(error instanceof RenderingCancelledException)) failed();
      });
      return () => task.cancel();
    },
  };
}

export default function PdfPreview({ file, fail }: PreviewProps) {
  const [sheets, setSheets] = useState<Sheet[]>();
  const unreadable = useEffectEvent(() => fail("Couldn’t open this PDF. It may be damaged or password protected."));
  useEffect(() => {
    const task = getDocument({ url: attachmentUrl(file.key) + "?preview", useWasm: false, disableAutoFetch: isLarge(file), disableStream: isLarge(file) });
    async function load() {
      const pdf = await task.promise;
      const pages = await Promise.all(Array.from({ length: pdf.numPages }, (_, i) => pdf.getPage(i + 1)));
      setSheets(pages.map(page => sheetOf(page, () => unreadable())));
    }
    void load().catch(() => {
      if (!task.destroyed) unreadable();
    });
    return () => { void task.destroy(); };
  }, [file]);
  return sheets ? <Pages sheets={sheets} /> : <Loading />;
}
