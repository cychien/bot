import { isUtf8 } from "node:buffer";
import { createHash, type Hash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { type FileHandle, open, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ATTACHMENT_MAX_BYTES, type BuckyAnswer, type DeskFrame, FILES_WATCHED, OUTPUT_MAX_BYTES, OUTPUT_PART_BYTES, type TurnId } from "../../chat/src/wire.ts";
import type { BoxConfig } from "./config.ts";
import { freshFetch } from "./freshfetch.ts";

type Desk = Pick<BoxConfig, "desk" | "botToken" | "project">;
type Problem = "outside" | "irregular" | "large" | "changed" | "missing";
interface Output {
  name: string;
  size: number;
  file: FileHandle;
  /** Changes with whatever happens to the file. */
  mark: string;
}
/** A null error: no answer. */
type Refusal = { error: string | null; status: number };
type Sent = { name: string } | Refusal;

const FOR_AGENT: Record<Problem, string> = {
  outside: "Put the file in this bot's workspace before attaching it.",
  irregular: "Only regular files can be attached. Archive folders first.",
  large: "The file is over 1 GB. Compress it or split it.",
  changed: "The file changed while it was being read. Finish writing it and try again.",
  missing: "Could not open that file. Check its path in the bot's workspace.",
};

const FOR_OWNER: Record<Problem, string> = {
  outside: "This file is outside the bot's workspace.",
  irregular: "This link leads to a folder. Open the terminal to look inside it.",
  large: "This file is over 1 GB. Open the terminal to work with it.",
  changed: "The bot is still writing this file. Try again in a moment.",
  missing: "There is no such file in the bot's workspace now.",
};

const READ_BYTES = 1024 * 1024;
/** Parts on their way at once. Each is held in memory. */
const LANES = 3;
const TRIES = 3;
const REQUEST_MS = 120_000;

export async function attachFile(config: Desk, turn: TurnId, path: string, fetcher: typeof fetch = freshFetch): Promise<BuckyAnswer> {
  const sent = await deliver(config, { turn }, turn, path, fetcher);
  if (typeof sent === "string") return { ok: false, text: FOR_AGENT[sent] };
  if ("name" in sent) return { ok: true, text: `Attached "${sent.name}" to this reply. The owner can open it in chat if supported or download the original.` };
  if (sent.error === null) return { ok: false, text: "Could not attach the file because Bucky could not be reached. The file is still on the bot's machine." };
  return { ok: false, text: sent.error || `Could not attach the file (HTTP ${sent.status}).` };
}

/** The files the owner opened from a link. */
export class OpenedFiles {
  private readonly config: Desk;
  private readonly fetcher: typeof fetch;
  private readonly sending = new Set<string>();
  /** The mark of each file as it was sent, by the path the owner's link gave. */
  private readonly marks = new Map<string, string>();

  constructor(config: Desk, fetcher: typeof fetch = freshFetch) {
    this.config = config;
    this.fetcher = fetcher;
  }

  /** Uploads the file, or answers why not. The path may end in the line it points at. The Desk asks again when the link
   * comes back, maybe while the file is still on its way. */
  async send({ id, path }: Pick<Extract<DeskFrame, { t: "file" }>, "id" | "path">): Promise<string | null> {
    if (this.sending.has(id)) return null;
    this.sending.add(id);
    try {
      const sent = await this.at(path, (place) => deliver(this.config, { ask: id }, "workspace", place, this.fetcher));
      if (typeof sent === "string") return FOR_OWNER[sent];
      if (!("name" in sent)) return sent.error || "The bot's machine could not send this file. Try again in a moment.";
      this.marks.delete(path);
      this.marks.set(path, sent.mark);
      if (this.marks.size > FILES_WATCHED) this.marks.delete(this.marks.keys().next().value!);
      return null;
    } finally {
      this.sending.delete(id);
    }
  }

  /** The paths whose file is still as it was sent. */
  async unchanged(): Promise<string[]> {
    const found = await Promise.all([...this.marks].map(async ([path, mark]) => {
      const now = await this.at(path, async (place) => {
        const output = await openOutput(this.config.project.dir, place);
        if (typeof output !== "string") await output.file.close();
        return output;
      });
      return typeof now !== "string" && now.mark === mark ? [path] : [];
    }));
    return found.flat();
  }

  private async at<T>(path: string, use: (path: string) => Promise<T | Problem>): Promise<T | Problem> {
    const found = await use(path);
    const line = /:\d+(?::\d+)?$/;
    return found === "missing" && line.test(path) ? use(path.replace(line, "")) : found;
  }
}

/** The upload's id is its content's, so sending the same file again stores nothing new. */
async function deliver(config: Desk, wanted: Record<string, string>, scope: string, path: string, fetcher: typeof fetch): Promise<Problem | Refusal | { name: string; mark: string }> {
  const output = await openOutput(config.project.dir, path);
  if (typeof output === "string") return output;
  const { name, size, file, mark } = output;
  try {
    const hash = createHash("sha256").update(JSON.stringify([scope, name]));
    const bytes = size <= ATTACHMENT_MAX_BYTES ? await readPart(file, 0, size) : null;
    if (bytes) hash.update(bytes);
    else await hashFile(file, size, hash);
    const unchanged = async () => markOf(await file.stat({ bigint: true })) === mark;
    if (!(await unchanged())) return "changed";
    const digest = hash.digest("hex");
    const id = [digest.slice(0, 8), digest.slice(8, 12), digest.slice(12, 16), digest.slice(16, 20), digest.slice(20, 32)].join("-");
    const send = sender(config, { ...wanted, id, name }, fetcher);
    const sent = bytes
      ? await send("PUT", {}, bytes, "ask" in wanted && isUtf8(bytes) && !bytes.includes(0))
      : await sendParts(send, file, size, unchanged);
    if (sent === "changed" || "error" in sent) return sent;
    return stored(sent, size) ? { name: sent.name, mark } : { error: "", status: 502 };
  } catch (error) {
    if (error instanceof Shrunk) return "changed";
    throw error;
  } finally {
    await file.close();
  }
}

type Reply = { key?: unknown; name?: unknown; size?: unknown; upload?: unknown; etag?: unknown };
type Send = (method: string, query: Record<string, string>, body?: Uint8Array<ArrayBuffer> | string, text?: boolean) => Promise<Reply | Refusal>;

function stored(reply: Reply, size: number): reply is { name: string } {
  return typeof reply.key === "string" && typeof reply.name === "string" && reply.size === size;
}

/** One request about a file, tried again where that can help. */
function sender(config: Desk, file: Record<string, string>, fetcher: typeof fetch): Send {
  return async (method, query, body, text = false) => {
    const url = new URL("/v1/box/artifacts", config.desk);
    url.protocol = config.desk.protocol === "wss:" ? "https:" : "http:";
    url.search = new URLSearchParams({ ...file, ...query }).toString();
    const init = { method, body, headers: { authorization: `Bearer ${config.botToken}`, ...(text ? { "content-type": "text/plain" } : {}) }, redirect: "error" as const };
    for (let tried = 1; ; tried++) {
      const answer = await fetcher(url, { ...init, signal: AbortSignal.timeout(REQUEST_MS) }).then(
        async (response): Promise<Reply | Refusal> => {
          const reply = await response.json().catch(() => null) as (Reply & { error?: unknown }) | null;
          if (response.ok && reply) return reply;
          return { error: typeof reply?.error === "string" ? reply.error : "", status: response.status };
        },
        (): Refusal => ({ error: null, status: 0 }),
      );
      if (!("error" in answer) || (answer.error !== null && answer.status < 500) || tried === TRIES) return answer;
      await sleep(tried * 500);
    }
  };
}

async function sendParts(send: Send, file: FileHandle, size: number, unchanged: () => Promise<boolean>): Promise<Reply | Refusal | "changed"> {
  const begun = await send("POST", { size: String(size) });
  if ("error" in begun || typeof begun.upload !== "string") return begun;
  const about = { size: String(size), upload: begun.upload };
  const parts: string[] = Array.from({ length: Math.ceil(size / OUTPUT_PART_BYTES) }, () => "");
  let next = 0;
  let sent = 0;
  let refused: Refusal | null = null;
  const lane = async () => {
    while (next < parts.length && !refused) {
      const part = next++;
      const at = part * OUTPUT_PART_BYTES;
      const bytes = await readPart(file, at, Math.min(OUTPUT_PART_BYTES, size - at));
      const answer = await send("PUT", { ...about, part: String(part + 1), sent: String(sent) }, bytes);
      if ("error" in answer) refused ??= answer;
      else if (typeof answer.etag !== "string") refused ??= { error: "", status: 502 };
      else {
        parts[part] = answer.etag;
        sent += bytes.length;
      }
    }
  };
  const lanes = await Promise.allSettled(Array.from({ length: LANES }, lane));
  const lost = lanes.find((l) => l.status === "rejected");
  if (!lost && !refused && (await unchanged())) return send("POST", { ...about, sent: String(sent) }, JSON.stringify({ parts }));
  await send("DELETE", about);
  if (lost) throw lost.reason;
  return refused ?? "changed";
}

/** The file ended before it should have. */
class Shrunk extends Error {}

async function readPart(file: FileHandle, at: number, length: number): Promise<Buffer<ArrayBuffer>> {
  const bytes = Buffer.allocUnsafeSlow(length);
  for (let read = 0; read < length; ) {
    const { bytesRead } = await file.read(bytes, read, length - read, at + read);
    if (bytesRead === 0) throw new Shrunk();
    read += bytesRead;
  }
  return bytes;
}

async function hashFile(file: FileHandle, size: number, hash: Hash): Promise<void> {
  for (let at = 0; at < size; at += READ_BYTES) hash.update(await readPart(file, at, Math.min(READ_BYTES, size - at)));
}

const markOf = (stat: BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

async function openOutput(dir: string, path: string): Promise<Output | Problem> {
  try {
    const root = await realpath(dir);
    const place = await realpath(resolve(root, path));
    const local = relative(root, place);
    if (local === ".." || local.startsWith(".." + sep) || isAbsolute(local)) return "outside";
    const file = await open(place, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat({ bigint: true });
    const problem = !stat.isFile() ? "irregular" : stat.size > OUTPUT_MAX_BYTES ? "large" : null;
    if (!problem) return { name: basename(path), size: Number(stat.size), file, mark: markOf(stat) };
    await file.close();
    return problem;
  } catch {
    return "missing";
  }
}
