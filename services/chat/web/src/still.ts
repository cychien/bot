import type { CSSProperties } from "react";

export interface Still {
  readonly size: { readonly width: number; readonly height: number };
  /** The picture that the chat shows of a film. */
  readonly frame?: string | undefined;
}

const WIDEST_FRAME = 1280;

/** How much larger than itself a small one is shown at most. */
const LARGEST = 2;

export function fitted({ width, height }: Still["size"]): CSSProperties {
  return { aspectRatio: `${width} / ${height}`, "--ratio": width / height, "--largest": `${width * LARGEST}px` } as CSSProperties;
}

/** What the chat already knows of the picture or the film it shows in `place`. */
export function stillOf(place: HTMLElement | null): Still | null {
  const seen = place?.querySelector<HTMLImageElement | HTMLVideoElement>("img, video");
  if (seen instanceof HTMLImageElement) return seen.naturalWidth ? { size: { width: seen.naturalWidth, height: seen.naturalHeight } } : null;
  if (!seen?.videoWidth) return null;
  return { size: { width: seen.videoWidth, height: seen.videoHeight }, frame: seen.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA ? frameOf(seen) : undefined };
}

function frameOf(film: HTMLVideoElement): string {
  const scale = Math.min(1, WIDEST_FRAME / film.videoWidth);
  const canvas = document.createElement("canvas");
  canvas.width = film.videoWidth * scale;
  canvas.height = film.videoHeight * scale;
  canvas.getContext("2d")!.drawImage(film, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.85);
}
