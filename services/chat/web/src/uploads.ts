import { SMALL_FILE_MAX_BYTES, UPLOAD_PART_BYTES, type AttachmentRef } from "../../src/clientwire";

/** A file beside what the owner writes. */
export interface Upload {
  id: string;
  name: string;
  size: number;
  /** Where the page can show it from. */
  preview: string | null;
  progress: number;
  ref: AttachmentRef | null;
  error: string | null;
  controller?: AbortController;
}

export function previewable(mime: string): boolean {
  return /^image\/(png|jpeg|gif|webp)$/.test(mime);
}

type StartingUpload = Upload & { controller: AbortController };

export function newUpload(file: File): StartingUpload {
  const preview = file.size <= SMALL_FILE_MAX_BYTES && previewable(file.type) ? URL.createObjectURL(file) : null;
  return { id: crypto.randomUUID(), controller: new AbortController(), name: file.name, size: file.size, preview, progress: 0, ref: null, error: null };
}

/** A file that a message already had. */
export function uploaded(ref: AttachmentRef): Upload {
  return { id: ref.key, name: ref.name, size: ref.size, preview: ref.size <= SMALL_FILE_MAX_BYTES && previewable(ref.mime) ? attachmentUrl(ref.key) : null, progress: 1, ref, error: null };
}

class UploadError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
  }
}

function send<T>(url: string, method: string, body: Blob | null, type: string, signal: AbortSignal, progress?: (sent: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    xhr.responseType = "json";
    xhr.setRequestHeader("content-type", type);
    const stop = () => xhr.abort();
    signal.addEventListener("abort", stop, { once: true });
    xhr.onloadend = () => signal.removeEventListener("abort", stop);
    xhr.onabort = () => reject(signal.reason ?? new UploadError("Upload cancelled.", false));
    xhr.upload.onprogress = e => { if (e.lengthComputable && e.total) progress?.(e.loaded); };
    xhr.onload = () => {
      if (xhr.status === 200 && xhr.response) resolve(xhr.response);
      else reject(new UploadError(xhr.response?.error ?? `Upload failed (${xhr.status}).`, xhr.status >= 500 || xhr.status === 408));
    };
    xhr.onerror = () => reject(new UploadError("Upload interrupted. Check your connection and attach the file again.", true));
    xhr.send(body);
  });
}

async function retry<T>(attempt: () => Promise<T>): Promise<T> {
  for (let n = 0; ; n++) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof UploadError) || !error.retryable || n === 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 400 * 3 ** n));
    }
  }
}

export async function uploadFile(bot: string, file: File, upload: StartingUpload, onProgress: (fraction: number) => void): Promise<AttachmentRef> {
  const url = "/v1/client/uploads?";
  const fileInfo = new URLSearchParams({ bot, name: file.name || "file" });
  const type = file.type || "application/octet-stream";
  const signal = upload.controller.signal;
  if (file.size <= SMALL_FILE_MAX_BYTES) {
    return send(url + fileInfo, "PUT", file, type, signal, sent => onProgress(sent / file.size));
  }

  const endpoint = url + "id=" + upload.id;
  const discard = () => { void fetch(endpoint, { method: "DELETE", keepalive: true }).catch(() => {}); };
  signal.addEventListener("abort", discard, { once: true });
  let reserved = false;
  try {
    const started = await retry(() => send<{ ok: true } | AttachmentRef>(`${endpoint}&${fileInfo}&size=${file.size}`, "POST", null, type, signal));
    if ("key" in started) return started;
    reserved = true;
    const parts: string[] = [];
    for (let offset = 0; offset < file.size; offset += UPLOAD_PART_BYTES) {
      const part = file.slice(offset, offset + UPLOAD_PART_BYTES);
      const progress = (sent: number) => onProgress(Math.min(0.99, (offset + sent) / file.size));
      const result = await retry(() => send<{ etag: string }>(`${endpoint}&part=${parts.length + 1}`, "PUT", part, type, signal, progress));
      parts.push(result.etag);
    }
    const body = new Blob([JSON.stringify({ parts })]);
    return await retry(() => send<AttachmentRef>(endpoint, "POST", body, "application/json", signal));
  } catch (error) {
    signal.removeEventListener("abort", discard);
    if (!signal.aborted && (reserved || (error instanceof UploadError && error.retryable))) discard();
    throw error;
  }
}

export function attachmentUrl(key: string): string {
  return `/v1/client/attachments/${encodeURIComponent(key)}`;
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}
