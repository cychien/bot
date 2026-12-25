import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { ATTACHMENT_MAX_BYTES, type BuckyAnswer, type DeskFrame, type TurnId } from "../../chat/src/wire.ts";
import type { BoxConfig } from "./config.ts";
import { freshFetch } from "./freshfetch.ts";

type Desk = Pick<BoxConfig, "desk" | "botToken" | "project">;
type Output = { name: string; bytes: Buffer<ArrayBuffer> };
type Problem = "outside" | "irregular" | "large" | "changed" | "missing";

const FOR_AGENT: Record<Problem, string> = {
  outside: "Put the file in this bot's workspace before attaching it.",
  irregular: "Only regular files can be attached. Archive folders first.",
  large: "The file is over 25 MB.",
  changed: "The file changed while it was being read. Finish writing it and try again.",
  missing: "Could not open that file. Check its path in the bot's workspace.",
};

const FOR_OWNER: Record<Problem, string> = {
  outside: "This file is outside the bot's workspace.",
  irregular: "This link leads to a folder. Open the terminal to look inside it.",
  large: "This file is over 25 MB. Open the terminal to work with it.",
  changed: "The bot is still writing this file. Try again in a moment.",
  missing: "There is no such file in the bot's workspace now.",
};

export async function attachFile(config: Desk, turn: TurnId, path: string, fetcher: typeof fetch = freshFetch): Promise<BuckyAnswer> {
  const file = await readOutput(config.project.dir, path);
  if (typeof file === "string") return { ok: false, text: FOR_AGENT[file] };
  const sent = await upload(config, { turn }, turn, file, fetcher);
  if ("name" in sent) return { ok: true, text: `Attached "${sent.name}" to this reply. The owner can open it in chat if supported or download the original.` };
  if (sent.error === null) return { ok: false, text: "Could not attach the file because Bucky could not be reached. The file is still on the bot's machine." };
  return { ok: false, text: sent.error || `Could not attach the file (HTTP ${sent.status}).` };
}

/** Uploads the file the owner opened a link to, or answers why not. The path may end in the line it points at. */
export async function sendFile(config: Desk, ask: Pick<Extract<DeskFrame, { t: "file" }>, "id" | "path">, fetcher: typeof fetch = freshFetch): Promise<string | null> {
  const place = /:\d+(?::\d+)?$/;
  let file = await readOutput(config.project.dir, ask.path);
  if (file === "missing" && place.test(ask.path)) file = await readOutput(config.project.dir, ask.path.replace(place, ""));
  if (typeof file === "string") return FOR_OWNER[file];
  const sent = await upload(config, { ask: ask.id }, "workspace", file, fetcher);
  return "name" in sent ? null : sent.error || "The bot's machine could not send this file. Try again in a moment.";
}

/** The upload's id is its content's, so sending the same file again stores nothing new. A null error: no answer. */
async function upload(config: Desk, wanted: Record<string, string>, scope: string, { name, bytes }: Output, fetcher: typeof fetch): Promise<{ name: string } | { error: string | null; status: number }> {
  const digest = createHash("sha256").update(JSON.stringify([scope, name])).update(bytes).digest("hex");
  const id = [digest.slice(0, 8), digest.slice(8, 12), digest.slice(12, 16), digest.slice(16, 20), digest.slice(20, 32)].join("-");
  const url = new URL("/v1/box/artifacts", config.desk);
  url.protocol = config.desk.protocol === "wss:" ? "https:" : "http:";
  url.search = new URLSearchParams({ ...wanted, id, name }).toString();
  const readable = "ask" in wanted && isUtf8(bytes) && !bytes.includes(0);
  try {
    const response = await fetcher(url, {
      method: "PUT", headers: { authorization: `Bearer ${config.botToken}`, ...(readable ? { "content-type": "text/plain" } : {}) }, body: bytes,
      redirect: "error", signal: AbortSignal.timeout(60_000),
    });
    const reply = await response.json().catch(() => null) as { key?: unknown; size?: unknown; name?: unknown; error?: unknown } | null;
    if (response.ok && typeof reply?.key === "string" && typeof reply.name === "string" && reply.size === bytes.length) return { name: reply.name };
    return { error: typeof reply?.error === "string" ? reply.error : "", status: response.status };
  } catch {
    return { error: null, status: 0 };
  }
}

async function readOutput(dir: string, path: string): Promise<Output | Problem> {
  try {
    const root = await realpath(dir);
    const file = await realpath(resolve(root, path));
    const local = relative(root, file);
    if (local === ".." || local.startsWith(".." + sep) || isAbsolute(local)) return "outside";
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return "irregular";
      if (stat.size > ATTACHMENT_MAX_BYTES) return "large";
      const buffer = Buffer.alloc(stat.size + 1);
      let read = 0;
      while (read < buffer.length) {
        const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      if (read !== stat.size) return "changed";
      return { name: basename(path), bytes: buffer.subarray(0, read) };
    } finally {
      await handle.close();
    }
  } catch {
    return "missing";
  }
}
