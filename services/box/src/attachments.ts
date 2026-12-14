// The owner's attachments for a turn: each downloaded from the chat Worker with the bot token into the project's
// attachments folder, where the bot's tools can open it again, and handed to Claude as content blocks: an image the
// model can see inline, every file by its path.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AttachmentRef } from "../../chat/src/wire.ts";
import type { BoxConfig } from "./config.ts";

export type UserBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

const INLINE_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** The Messages API refuses an image over 5 MB once base64-encoded. */
const INLINE_IMAGE_MAX_BYTES = 3_750_000;

export function attachmentsUrl(desk: URL, key: string): string {
  const base = new URL(desk.href.replace(/^ws/, "http"));
  return new URL(`/v1/box/attachments/${encodeURIComponent(key)}`, base).href;
}

/** The turn's content: its text, a line naming where each file was saved (or why it was not), and each image small
 * enough to inline. A file that cannot be fetched still lets the turn run, so the bot can say what is missing. */
export async function turnContent(
  config: Pick<BoxConfig, "desk" | "botToken" | "project">,
  text: string,
  refs: AttachmentRef[],
  fetcher: typeof fetch = fetch,
): Promise<UserBlock[]> {
  const lines: string[] = [];
  const images: UserBlock[] = [];
  for (const ref of refs) {
    const [, , folder = "file"] = ref.key.split("/");
    const path = join(config.project.dir, "attachments", folder, ref.name);
    try {
      const response = await fetcher(attachmentsUrl(config.desk, ref.key), { headers: { authorization: `Bearer ${config.botToken}` } });
      if (!response.ok) throw new Error(`the chat answered ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      mkdirSync(join(config.project.dir, "attachments", folder), { recursive: true });
      writeFileSync(path, bytes);
      lines.push(`- ${path} (${ref.mime}, ${bytes.length} bytes)`);
      if (INLINE_IMAGES.has(ref.mime) && bytes.length <= INLINE_IMAGE_MAX_BYTES) {
        images.push({ type: "image", source: { type: "base64", media_type: ref.mime, data: bytes.toString("base64") } });
      }
    } catch (error) {
      lines.push(`- ${ref.name}: could not be downloaded (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  const files = `The owner attached ${refs.length === 1 ? "a file" : `${refs.length} files`}:\n${lines.join("\n")}`;
  return [...images, { type: "text", text: text.trim() ? `${text}\n\n${files}` : files }];
}
