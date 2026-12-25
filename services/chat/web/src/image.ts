import { AVATAR_LIMIT } from "../../src/clientwire";

/** An image file as a square data URL of `size` px within AVATAR_LIMIT, cropped from the center: a bot's picture is
 * stored inline, so it is made small before it leaves the browser. */
export async function resizeImage(file: File, size: number): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("Choose an image file.");
  if (file.size > 10 * 1024 * 1024) throw new Error("The image is too large. Choose a file under 10 MB.");
  const bitmap = await loadBitmap(file).catch(() => {
    throw new Error("Could not read this image.");
  });
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This browser cannot process images.");
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
  return encodePicture(canvas, context);
}

/** Safari cannot write WebP and answers with a PNG, which for a photo is over the limit; JPEG is what it can write small. */
export function encodePicture(canvas: Pick<HTMLCanvasElement, "width" | "height" | "toDataURL">, context: Pick<CanvasRenderingContext2D, "globalCompositeOperation" | "fillStyle" | "fillRect">): string {
  const preferred = canvas.toDataURL("image/webp", 0.86);
  if (preferred.length <= AVATAR_LIMIT) return preferred;
  // JPEG has no transparency and would turn it black.
  context.globalCompositeOperation = "destination-over";
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  for (const quality of [0.86, 0.6]) {
    const picture = canvas.toDataURL("image/jpeg", quality);
    if (picture.length <= AVATAR_LIMIT) return picture;
  }
  throw new Error("This image has too much detail. Choose another one.");
}

async function loadBitmap(file: File): Promise<CanvasImageSource & { readonly width: number; readonly height: number }> {
  if (file.type !== "image/svg+xml" && "createImageBitmap" in window) return createImageBitmap(file);
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}
