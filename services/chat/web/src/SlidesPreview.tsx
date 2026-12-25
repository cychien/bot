import { buildPresentation, parseZipLazyMedia, PptxViewer, RECOMMENDED_ZIP_LIMITS } from "@aiden0z/pptx-renderer";
import { useEffect, useMemo } from "react";
import { Loading, type PreviewProps, useFile } from "./previewFile";
import { Pages, type Sheet } from "./Stage";

async function open(bytes: Uint8Array<ArrayBuffer>) {
  const files = await parseZipLazyMedia(bytes.buffer, RECOMMENDED_ZIP_LIMITS);
  const viewer = new PptxViewer(document.createElement("div"), { externalMedia: "block", pdfjs: false });
  viewer.load(buildPresentation(files, { lazySlides: true }));
  if (!viewer.slideCount) throw new Error("No slides");
  return viewer;
}

export default function SlidesPreview({ file, fail }: PreviewProps) {
  const viewer = useFile(file, open, () => fail("Couldn’t open these slides. The file may be damaged or password protected."));
  useEffect(() => () => viewer?.destroy(), [viewer]);
  const sheets = useMemo(() => viewer && Array.from({ length: viewer.slideCount }, (_, index): Sheet => ({
    width: viewer.slideWidth,
    height: viewer.slideHeight,
    draw(host, width) {
      const slide = viewer.renderThumbnailToContainer(index, host, { width });
      return () => {
        slide?.dispose();
        host.replaceChildren();
      };
    },
  })), [viewer]);
  return sheets ? <Pages sheets={sheets} /> : <Loading />;
}
