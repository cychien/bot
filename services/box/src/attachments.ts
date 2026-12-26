// The owner's attachments for a turn: each downloaded from the chat Worker with the bot token into the project's
// attachments folder, where the bot's tools can open it again, and handed to Claude as content blocks: an image the
// model can see inline, every file by its path.
import { createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebStream } from "node:stream/web";
import { SMALL_FILE_MAX_BYTES, attachmentRefs, type AttachmentRef, type BuckyAnswer, FILE_MAX_BYTES } from "../../chat/src/wire.ts";
import type { BoxConfig } from "./config.ts";
import type { Downloads } from "./downloads.ts";
import { freshFetch } from "./freshfetch.ts";

export type UserBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

const INLINE_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** The Messages API refuses an image over 5 MB once base64-encoded. */
const INLINE_IMAGE_MAX_BYTES = 3_750_000;

/** Below this rate a download is taken for a dead one. */
const SLOWEST_BYTES_PER_MS = 500;

export function attachmentsUrl(desk: URL, key: string): string {
  const base = new URL(desk.href.replace(/^ws/, "http"));
  return new URL(`/v1/box/attachments/${encodeURIComponent(key)}`, base).href;
}

type FileConfig = Pick<BoxConfig, "desk" | "botToken" | "project">;

export async function openReplyFile(
  config: FileConfig, answer: BuckyAnswer, fetcher: typeof fetch = freshFetch, downloads?: Downloads, signal?: AbortSignal,
): Promise<BuckyAnswer> {
  const ref = answer.attachment;
  if (!ref) return answer;
  const grant = answer.fileGrant;
  if (grant && (!grant.token || !signal || signal.aborted || grant.deadline <= Date.now())) {
    return { ok: false, text: "Large file processing is no longer active." };
  }
  try {
    const download = () => downloadAttachment(config, ref, fetcher, grant?.token, signal);
    const cached = downloads && ref.size > SMALL_FILE_MAX_BYTES;
    const path = cached ? await downloads.open(ref, download, signal) : await download();
    signal?.throwIfAborted();
    return { ok: true, text: JSON.stringify({ path, size: ref.size, ...(cached && { temporary: true }) }) };
  } catch (error) {
    return { ok: false, text: `Could not open this file: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Where the file now is. */
async function downloadAttachment(
  config: FileConfig, ref: AttachmentRef, fetcher: typeof fetch = freshFetch, token?: string, active?: AbortSignal,
): Promise<string> {
  if (!attachmentRefs([ref], FILE_MAX_BYTES) || /[/\\\x00-\x1f]/.test(ref.name) || ref.name === "." || ref.name === "..") throw new Error("invalid attachment");
  const timeout = AbortSignal.timeout(60_000 + Math.ceil(ref.size / SLOWEST_BYTES_PER_MS));
  const signal = active ? AbortSignal.any([timeout, active]) : timeout;
  const response = await fetcher(attachmentsUrl(config.desk, ref.key), {
    headers: { authorization: `Bearer ${config.botToken}`, ...(token && { "x-bucky-file-grant": token }) }, redirect: "error", signal,
  });
  if (!response.ok) throw new Error(`the chat answered ${response.status}`);
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) !== ref.size) {
    await response.body?.cancel();
    throw new Error("the file size does not match the upload");
  }
  const root = join(config.project.dir, "attachments");
  await mkdir(root, { recursive: true });
  if (!(await lstat(root)).isDirectory()) throw new Error("invalid attachments directory");
  const base = join(root, ref.key.split("/").at(-2)!);
  const dir = await mkdir(base).then(() => base, (error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
    return mkdtemp(base + "-");
  });
  const path = join(dir, ref.name);
  const body = response.body ? Readable.fromWeb(response.body as WebStream<Uint8Array>) : Readable.from([]);
  try {
    await pipeline(body, createWriteStream(path, { flags: "wx" }), { signal });
    if ((await lstat(path)).size !== ref.size) throw new Error("the file size does not match the upload");
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return path;
}

/** The turn's content: its text, a line naming where each file was saved (or why it was not), and each image small
 * enough to inline. A file that cannot be fetched still lets the turn run, so the bot can say what is missing. */
export async function turnContent(
  config: FileConfig,
  text: string,
  refs: AttachmentRef[],
  fetcher: typeof fetch = freshFetch,
): Promise<UserBlock[]> {
  const lines: string[] = [];
  const images: UserBlock[] = [];
  for (const ref of refs) {
    try {
      const path = await downloadAttachment(config, ref, fetcher);
      lines.push(`- ${path} (${ref.mime}, ${ref.size} bytes)`);
      if (INLINE_IMAGES.has(ref.mime) && ref.size <= INLINE_IMAGE_MAX_BYTES) {
        images.push({ type: "image", source: { type: "base64", media_type: ref.mime, data: (await readFile(path)).toString("base64") } });
      }
    } catch (error) {
      lines.push(`- ${ref.name}: could not be downloaded (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  const files = `The owner attached ${refs.length === 1 ? "a file" : `${refs.length} files`}:\n${lines.join("\n")}`;
  return [...images, { type: "text", text: text.trim() ? `${text}\n\n${files}` : files }];
}
