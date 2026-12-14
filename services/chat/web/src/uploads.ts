import type { AttachmentRef } from "../../src/clientwire";

export interface Upload {
  id: string;
  file: File;
  preview: string | null;
  progress: number;
  ref: AttachmentRef | null;
  error: string | null;
}

const PREVIEWABLE = /^image\/(png|jpeg|gif|webp)$/;

export function newUpload(file: File): Upload {
  return { id: crypto.randomUUID(), file, preview: PREVIEWABLE.test(file.type) ? URL.createObjectURL(file) : null, progress: 0, ref: null, error: null };
}

/** PUTs one file with XMLHttpRequest, the only browser API that reports upload progress. */
export function uploadFile(bot: string, file: File, onProgress: (fraction: number) => void): Promise<AttachmentRef> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", `/v1/client/uploads?bot=${encodeURIComponent(bot)}&name=${encodeURIComponent(file.name || "file")}`);
    xhr.setRequestHeader("content-type", file.type || "application/octet-stream");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      const body = (() => {
        try {
          return JSON.parse(xhr.responseText) as AttachmentRef & { error?: string };
        } catch {
          return null;
        }
      })();
      if (xhr.status === 200 && body) resolve(body);
      else reject(new Error(body?.error ?? `Upload failed (${xhr.status}).`));
    };
    xhr.onerror = () => reject(new Error("Upload failed: offline."));
    xhr.send(file);
  });
}

export function attachmentUrl(key: string): string {
  return `/v1/client/attachments/${encodeURIComponent(key)}`;
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
