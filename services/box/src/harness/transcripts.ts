// What was said in a native session, read from the harness's own transcript on disk: what the terminal view writes
// back to the chat. Only the owner's words and the bot's text are read, by named fields; a raw line is never forwarded,
// since Claude Code's lines carry request routes with credentials.
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { BackfillMessage } from "../../../chat/src/wire.ts";
import { CARRY_ON } from "../home.ts";

/** Claude Code's folder for a working directory: every character but a letter or digit becomes "-". */
export function claudeProjectDir(configDir: string, cwd: string): string {
  return join(configDir, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
}

/** A Claude Code session's transcript, in the folder it was last written to; null when none. The file moves with a session
 * that enters or leaves a worktree by Claude Code's own tool, so it is found by the session's id. */
export function claudeTranscript(configDir: string, session: string): string | null {
  const projects = join(configDir, "projects");
  let newest: { path: string; at: number } | null = null;
  let folders: string[];
  try {
    folders = readdirSync(projects, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return null;
  }
  for (const folder of folders) {
    const path = join(projects, folder, `${session}.jsonl`);
    const at = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    if (at !== undefined && (newest === null || at > newest.at)) newest = { path, at };
  }
  return newest?.path ?? null;
}

/** A Codex thread's rollout file, found under sessions/YYYY/MM/DD by the thread id it ends with; null when none. */
export function codexRollout(codexHome: string, thread: string): string | null {
  const suffix = `-${thread}.jsonl`;
  const walk = (dir: string, depth: number): string | null => {
    let names: string[];
    try {
      names = readdirSync(dir).sort().reverse();
    } catch {
      return null;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (depth === 0) {
        if (name.startsWith("rollout-") && name.endsWith(suffix)) return path;
        continue;
      }
      if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
        const found = walk(path, depth - 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(join(codexHome, "sessions"), 3);
}

export function readText(path: string | null): string {
  if (path === null) return "";
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** The size of the file at `path`, 0 when there is none. */
export function sizeOf(path: string | null): number {
  return path === null ? 0 : statSync(path, { throwIfNoEntry: false })?.size ?? 0;
}

/** The bytes of `path` from `start` to `end`, as text; empty when it cannot be read. */
export function readRange(path: string, start: number, end: number): string {
  if (end <= start) return "";
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(end - start);
    const read = readSync(fd, buffer, 0, buffer.length, start);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

type Line = Record<string, unknown>;

function lines(text: string): Line[] {
  const out: Line[] = [];
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    try {
      const value = JSON.parse(raw) as unknown;
      if (value && typeof value === "object") out.push(value as Line);
    } catch {
      continue;
    }
  }
  return out;
}

const at = (line: Line): number => {
  const parsed = typeof line.timestamp === "string" ? Date.parse(line.timestamp) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
};

/** Context the harness or the box put into a user message, not the owner's words. */
const INJECTED = /^\s*(?:<(?:command-|local-command|bash-|system-reminder|environment_context|user_instructions|turn_aborted)|# AGENTS\.md instructions)/;

/** A run of the bot's text messages, kept as one message: the bot's reply to what came before it. */
class Messages {
  readonly list: BackfillMessage[] = [];
  owner(id: string, blocks: string[], when: number): void {
    const text = blocks.map((block) => block.replace(CARRY_ON, "").trim()).findLast(Boolean);
    if (text === undefined || INJECTED.test(text)) return;
    this.list.push({ id, role: "owner", text, at: when });
  }
  bot(id: string, text: string, when: number): void {
    if (text.trim() === "") return;
    const last = this.list.at(-1);
    if (last?.role === "bot") this.list[this.list.length - 1] = { id, role: "bot", text: `${last.text}\n\n${text}`, at: when };
    else this.list.push({ id, role: "bot", text, at: when });
  }
}

function texts(content: unknown, type: string): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const b = block as { type?: unknown; text?: unknown };
    return b && b.type === type && typeof b.text === "string" ? [b.text] : [];
  });
}

/** Claude Code's transcript: the conversation is the chain of `parentUuid` back from the newest line, so a branch left
 * behind by a rewind is not read. The owner's words are a user line's last text block (a handoff comes before it);
 * tool results and meta lines are not words. */
export function claudeMessages(text: string): BackfillMessage[] {
  const byId = new Map<string, Line>();
  let leaf: string | null = null;
  for (const line of lines(text)) {
    if (typeof line.uuid !== "string") continue;
    byId.set(line.uuid, line);
    leaf = line.uuid;
  }
  const chain: Line[] = [];
  const seen = new Set<string>();
  for (let id = leaf; id !== null && !seen.has(id); ) {
    const line = byId.get(id);
    if (!line) break;
    seen.add(id);
    chain.push(line);
    id = typeof line.parentUuid === "string" ? line.parentUuid : null;
  }
  chain.reverse();
  const out = new Messages();
  for (const line of chain) {
    if (line.isMeta === true || line.isSynthetic === true || line.isCompactSummary === true) continue;
    const message = line.message as { role?: unknown; content?: unknown } | undefined;
    if (line.type === "user" && message?.role === "user") {
      const said = texts(message.content, "text");
      if (said.length) out.owner(String(line.uuid), said, at(line));
    } else if (line.type === "assistant" && message?.role === "assistant") {
      const said = texts(message.content, "text").join("\n\n");
      out.bot(String(line.uuid), said, at(line));
    }
  }
  return out.list;
}

/** "Sonnet 5.5" out of Claude Code's answer to `/model`, "Set model to `Sonnet 5.5 (default)` and …". */
const SET_MODEL = /<local-command-stdout>Set model to `([^`]+)`/;
const MODEL_NAME = /[A-Za-z]+(?: [A-Za-z]+)* \d+(?:\.\d+)*/;

/** The model Claude Code lines name last: the owner's `/model`, or the model a reply ran on. Null when none does. */
export function claudeModel(text: string): string | null {
  let model: string | null = null;
  for (const line of lines(text)) {
    const message = line.message as { model?: unknown; content?: unknown } | undefined;
    if (line.type === "assistant" && typeof message?.model === "string" && !message.model.startsWith("<")) model = message.model;
    else if (line.type === "user" && typeof message?.content === "string") {
      const set = SET_MODEL.exec(message.content)?.[1];
      const name = set === undefined ? undefined : MODEL_NAME.exec(set)?.[0];
      if (name) model = name;
    }
  }
  return model;
}

/** The model a Codex rollout's lines name last: each turn's context says the model it runs on. */
export function codexModel(text: string): string | null {
  let model: string | null = null;
  for (const line of lines(text)) {
    const payload = line.payload as { model?: unknown } | undefined;
    if (line.type === "turn_context" && typeof payload?.model === "string") model = payload.model;
  }
  return model;
}

/** A Codex rollout: its `response_item` messages, the owner's as a user message's last text block, skipping the
 * instructions and environment Codex puts in as user messages. */
export function codexMessages(text: string): BackfillMessage[] {
  const out = new Messages();
  let n = 0;
  for (const line of lines(text)) {
    n += 1;
    if (line.type !== "response_item") continue;
    const p = line.payload as { type?: unknown; role?: unknown; id?: unknown; content?: unknown } | undefined;
    if (p?.type !== "message") continue;
    const id = typeof p.id === "string" && p.id !== "" ? p.id : `line-${n}`;
    if (p.role === "user") {
      const said = texts(p.content, "input_text");
      if (said.length && !INJECTED.test(said[0]!)) out.owner(id, said, at(line));
    } else if (p.role === "assistant") {
      out.bot(id, texts(p.content, "output_text").join("\n\n"), at(line));
    }
  }
  return out.list;
}

/** The messages said after the terminal opened: after `start` (the transcript's newest message then), or, when that
 * message is gone from the conversation (a compaction, a rewind), the ones written since `since`. */
export function saidSince(messages: readonly BackfillMessage[], start: string | null, since: number): BackfillMessage[] {
  if (start === null) return [...messages];
  const i = messages.findIndex((m) => m.id === start);
  return i >= 0 ? messages.slice(i + 1) : messages.filter((m) => m.at >= since);
}
