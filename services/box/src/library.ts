// The owner's library (the global AGENTS.md and the skills) changed: skit brings this Sprite up to the saved commit, the
// supervisor retires processes that read the old one, and the Desk hears whether this bot has it.
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync, unwatchFile, watchFile } from "node:fs";
import type { BoxFrame } from "../../chat/src/wire.ts";

export type LibraryReport = Extract<BoxFrame, { t: "library" }>;

const DETAIL_LIMIT = 600;

export class LibrarySync {
  private child: ChildProcess | null = null;
  private wanted: string | null = null;

  private readonly command: string[];
  private readonly report: (frame: LibraryReport) => void;
  private readonly refreshed: () => void;
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawner: typeof spawn;

  /** `refreshed` runs after every update that succeeded, whether or not it changed anything. */
  constructor(command: string[], report: (frame: LibraryReport) => void, refreshed: () => void, env: NodeJS.ProcessEnv = process.env, spawner: typeof spawn = spawn) {
    this.command = command;
    this.report = report;
    this.refreshed = refreshed;
    this.env = env;
    this.spawner = spawner;
  }

  busy(): boolean {
    return this.child !== null;
  }

  /** The Desk's `library`: update to `commit`, or, while an update runs, to the newest commit asked for after it. */
  sync(commit: string): void {
    if (this.child !== null) {
      this.wanted = commit;
      return;
    }
    let output = "";
    const [bin, ...args] = this.command;
    const child = this.spawner(bin!, [...args, "update", "--at-least", commit], { env: this.env, stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const done = (ok: boolean, detail: string | null) => {
      if (this.child !== child) return;
      this.child = null;
      if (ok) this.refreshed();
      this.report({ t: "library", commit, ok, detail: ok ? null : (detail ?? output.trim()).slice(-DETAIL_LIMIT) || "skit update failed" });
      const next = this.wanted;
      this.wanted = null;
      if (next !== null && next !== commit) this.sync(next);
    };
    child.on("error", (error) => done(false, `skit did not start: ${error.message}`));
    child.on("close", (code) => done(code === 0, null));
  }
}

const WATCH_INTERVAL_MS = 2000;

/** What skit installed, as its state file records it: whoever runs skit (the Desk's library frame, the bot's own agent,
 * or the owner over ssh), `changed` runs once the record differs from the one seen before. */
export class LibraryWatch {
  private seen: string;
  private readonly path: string;
  private readonly changed: () => void;

  constructor(path: string, changed: () => void) {
    this.path = path;
    this.changed = changed;
    this.seen = this.read();
    watchFile(path, { interval: WATCH_INTERVAL_MS, persistent: false }, () => this.check());
  }

  /** Compare the record now, without waiting for the next poll. */
  check(): void {
    const now = this.read();
    if (now === this.seen) return;
    this.seen = now;
    this.changed();
  }

  close(): void {
    unwatchFile(this.path);
  }

  private read(): string {
    try {
      return readFileSync(this.path, "utf8");
    } catch {
      return "";
    }
  }
}
