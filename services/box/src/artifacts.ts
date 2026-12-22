import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { ATTACHMENT_MAX_BYTES, type BuckyAnswer, type TurnId } from "../../chat/src/wire.ts";
import type { BoxConfig } from "./config.ts";

export async function attachFile(
  config: Pick<BoxConfig, "desk" | "botToken" | "project">,
  turn: TurnId,
  path: string,
  fetcher: typeof fetch = fetch,
): Promise<BuckyAnswer> {
  const result = await readOutput(config.project.dir, path);
  if ("error" in result) return { ok: false, text: result.error };
  const { name, bytes } = result;
  const digest = createHash("sha256").update(JSON.stringify([turn, name])).update(bytes).digest("hex");
  const id = [digest.slice(0, 8), digest.slice(8, 12), digest.slice(12, 16), digest.slice(16, 20), digest.slice(20, 32)].join("-");
  const url = new URL("/v1/box/artifacts", config.desk);
  url.protocol = config.desk.protocol === "wss:" ? "https:" : "http:";
  url.search = new URLSearchParams({ turn, id, name }).toString();
  try {
    const response = await fetcher(url, {
      method: "PUT", headers: { authorization: `Bearer ${config.botToken}` }, body: bytes,
      redirect: "error", signal: AbortSignal.timeout(60_000),
    });
    const reply = await response.json().catch(() => null) as { key?: unknown; size?: unknown; name?: unknown; error?: unknown } | null;
    if (response.ok && typeof reply?.key === "string" && typeof reply.name === "string" && reply.size === bytes.length) {
      return { ok: true, text: `Attached "${reply.name}" to this reply. The owner can download it from the chat.` };
    }
    return { ok: false, text: typeof reply?.error === "string" ? reply.error : `Could not attach the file (HTTP ${response.status}).` };
  } catch {
    return { ok: false, text: "Could not attach the file because Bucky could not be reached. The file is still on the bot's machine." };
  }
}

async function readOutput(dir: string, path: string): Promise<{ name: string; bytes: Buffer<ArrayBuffer> } | { error: string }> {
  try {
    const root = await realpath(dir);
    const file = await realpath(resolve(root, path));
    const local = relative(root, file);
    if (local === ".." || local.startsWith(".." + sep) || isAbsolute(local)) return { error: "Put the file in this bot's workspace before attaching it." };
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return { error: "Only regular files can be attached. Archive folders first." };
      if (stat.size > ATTACHMENT_MAX_BYTES) return { error: "The file is over 25 MB." };
      const buffer = Buffer.alloc(stat.size + 1);
      let read = 0;
      while (read < buffer.length) {
        const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      if (read !== stat.size) return { error: "The file changed while it was being read. Finish writing it and try again." };
      return { name: basename(path), bytes: buffer.subarray(0, read) };
    } finally {
      await handle.close();
    }
  } catch {
    return { error: "Could not open that file. Check its path in the bot's workspace." };
  }
}
