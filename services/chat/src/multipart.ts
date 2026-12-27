import { UPLOAD_PART_BYTES } from "./wire";

export const byteCount = (value: string | null) => (value !== null && /^\d{1,15}$/.test(value) ? Number(value) : NaN);

export function partProblem(size: number, part: number, length: number): string | null {
  const offset = (part - 1) * UPLOAD_PART_BYTES;
  if (!Number.isInteger(part) || offset < 0 || offset >= size) return "There is no such part.";
  return length === Math.min(UPLOAD_PART_BYTES, size - offset) ? null : "The part has the wrong size.";
}

export async function uploadPart(request: Request, upload: R2MultipartUpload, size: number, part: number): Promise<Response> {
  const due = byteCount(request.headers.get("content-length"));
  const error = partProblem(size, part, due);
  if (error || !request.body) return Response.json({ error: error ?? "The part has the wrong size." }, { status: 400 });
  const { etag } = await upload.uploadPart(part, request.body.pipeThrough(new FixedLengthStream(due)));
  return Response.json({ etag });
}

export function uploadParts(parts: unknown, size: number): R2UploadedPart[] | null {
  if (!Array.isArray(parts) || parts.length !== Math.ceil(size / UPLOAD_PART_BYTES) ||
      !parts.every(tag => typeof tag === "string" && tag.length > 0 && tag.length <= 200)) return null;
  return parts.map((etag, index) => ({ partNumber: index + 1, etag }));
}
