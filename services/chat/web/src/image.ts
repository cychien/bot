/** An image file as a square WebP data URL of `size` px, cropped from the center: a bot's picture is stored inline,
 * so it is made small before it leaves the browser. */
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
  return canvas.toDataURL("image/webp", 0.86);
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
