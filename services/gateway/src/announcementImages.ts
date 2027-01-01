export const IMAGE_LIMIT = 2 * 1024 * 1024;
const IMAGES = "announcements/";
const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };
const IMAGE_NAME = /^[0-9a-f]{64}\.(png|jpg|webp)$/;

function imageType(bytes: Uint8Array): string | null {
  const text = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (text(0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  return text(0, 4) === "RIFF" && text(8, 12) === "WEBP" ? "webp" : null;
}

/** Keeps a picture under the hash of its content, so its address can be cached for good. */
export async function keepImage(bucket: R2Bucket, file: File): Promise<{ image: string } | { error: string }> {
  if (file.size > IMAGE_LIMIT) return { error: "圖片最大 2 MB。" };
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = imageType(bytes);
  if (!type) return { error: "圖片要是 PNG、JPEG 或 WebP。" };
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const image = `${hash}.${type}`;
  await bucket.put(IMAGES + image, bytes, { httpMetadata: { contentType: IMAGE_TYPES[type]! } });
  return { image };
}

export async function announcementImage(bucket: R2Bucket, name: string): Promise<Response | null> {
  const type = IMAGE_NAME.exec(name)?.[1];
  const object = type && (await bucket.get(IMAGES + name));
  if (!object) return null;
  return new Response(object.body, {
    headers: {
      "content-type": IMAGE_TYPES[type]!,
      "content-length": String(object.size),
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
    },
  });
}
