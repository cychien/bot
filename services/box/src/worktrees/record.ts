// What Bucky keeps about one worktree: bucky.json in the worktree's own git directory, so it outlives a renamed branch
// and goes when the worktree goes. Only the box writes it.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SessionId } from "../../../chat/src/wire.ts";

export interface WorktreeRecord {
  id: string;
  /** The chats that asked for it. The last one has it now. */
  sessions: SessionId[];
  /** The first of its ports. */
  port: number;
  /** The files copied into it that git ignores, and the SHA-256 each came with. */
  files: Record<string, string>;
  /** When a chat last asked for it. */
  openedAt: number;
  /** When git last changed something in it, a chat asked for it, or a turn of the chat that uses it ended. */
  usedAt: number;
  /** How many things would be lost with it, as last seen: files, and repositories inside it with commits of their own. */
  changes: number;
}

const NAME = "bucky.json";

/** The git directory of the linked worktree at `dir`, or null for any other folder. */
export function linkedGitDir(dir: string): string | null {
  try {
    const found = /^gitdir: (.+)$/m.exec(readFileSync(join(dir, ".git"), "utf8"))?.[1];
    return found?.includes("/worktrees/") ? resolve(dir, found) : null;
  } catch {
    return null;
  }
}

export function readRecord(gitDir: string): WorktreeRecord | null {
  try {
    return JSON.parse(readFileSync(join(gitDir, NAME), "utf8")) as WorktreeRecord;
  } catch {
    return null;
  }
}

/** Fails once git removed the directory: making it again would bring back a worktree that is gone. */
export function writeRecord(gitDir: string, record: WorktreeRecord): void {
  const path = join(gitDir, NAME);
  writeFileSync(`${path}.tmp`, JSON.stringify(record));
  renameSync(`${path}.tmp`, path);
}
