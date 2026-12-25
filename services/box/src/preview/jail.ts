// The sprite side of the jail. Rule: nothing on this side opens a path under /srv/preview; every read or write there is a
// jailed task, so a link a preview planted is only ever followed by the `preview` user inside the jail.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import type { Boot } from "./app.ts";
import type { ServiceName } from "./names.ts";

export const SPEC_VERSION = 1;
export const JAIL_FAILED = 70;
export const TIMED_OUT = 124;
/** A task's output and exit are the preview's to shape, so none may hold `up` or `down` for good. */
export const TASK_TIMEOUT_MS: Record<JailTask["kind"], number> = { export: 600_000, install: 1_800_000, switch: 60_000, inspect: 30_000, remove: 300_000, has: 30_000, shoot: 600_000 };
export const LOG_LINES = 40;
export const LINE_MAX = 4096;
/** A shoot frame carries one PNG in base64: 8 MB of image and its JSON. */
export const FRAME_MAX = 12 * 1024 * 1024;
/** Where jail.sh puts a read-only copy of this folder before it hides /home/sprite: the jailed side's only code. */
export const RUNTIME_MOUNT = "/run/preview-runtime";

/** What a service start runs. Resolved once by `up` from the owner's copy of the contract: a restart after a wake reads
 * only this, so a preview that rewrites its own app.json gains no test key. */
export interface ServeSpec {
  v: typeof SPEC_VERSION;
  kind: "serve";
  service: ServiceName;
  port: number;
  appPort: number;
  head: string;
  dir: string;
  origin: string;
  env: Record<string, string>;
  boot: Boot;
}

/** One page a shoot opens: `url` starts at the target's sign-in route for a reviewer's visit (`viaSignIn`). */
export interface Visit {
  group: "smoke" | "named";
  name: string;
  origin: string;
  path: string;
  url: string;
  selector: string | null;
  fullPage: boolean;
  /** A named shot must end on its own page; a smoke page may move on. */
  stays: boolean;
  viaSignIn: boolean;
}

export type JailTask =
  /** stdin is a tar stream of the head's tree, unpacked into a new `<service>/<head>/`. */
  | { v: typeof SPEC_VERSION; kind: "export"; service: ServiceName; head: string }
  | { v: typeof SPEC_VERSION; kind: "install"; service: ServiceName; head: string; dir: string; command: string; env: Record<string, string> }
  /** `current` -> head, every other `<sha>` folder removed. */
  | { v: typeof SPEC_VERSION; kind: "switch"; service: ServiceName; head: string }
  /** The stage the last start failed at, if any, as one JSON line, then the last LOG_LINES of its log. */
  | { v: typeof SPEC_VERSION; kind: "inspect"; service: ServiceName }
  | { v: typeof SPEC_VERSION; kind: "remove"; service: ServiceName }
  /** The head's tree is there: `up` with an exported head skips the export. */
  | { v: typeof SPEC_VERSION; kind: "has"; service: ServiceName; head: string }
  /** Each visit photographed in a browser: one ShotFrame line on stdout per visit. */
  | { v: typeof SPEC_VERSION; kind: "shoot"; revision: string; allowed: string[]; visits: Visit[] };

export type JailSpec = ServeSpec | JailTask;
/** A task on one service's folder: every kind but `shoot`. */
export type ServiceTask = Exclude<JailTask, { kind: "shoot" }>;

export interface TaskResult {
  code: number;
  /** The task's output: untrusted text, shown and never parsed but for `inspect`'s first line. */
  lines: string[];
}

export class Jail {
  private readonly script: string;
  private readonly tasksDir: string;
  private readonly spawner: typeof spawn;

  constructor(script: string, tasksDir: string, spawner: typeof spawn = spawn) {
    this.script = script;
    this.tasksDir = tasksDir;
    this.spawner = spawner;
  }

  /** The registered argv never changes with the head: the launch spec carries it. */
  serviceArgv(service: ServiceName, port: number): string[] {
    return ["sudo", this.script, service, String(port)];
  }

  isService(argv: readonly string[]): boolean {
    return argv.length === 4 && argv[0] === "sudo" && argv[1] === this.script;
  }

  /** With `frames`, each stdout line goes there whole (up to FRAME_MAX) and only stderr is the task's log. */
  async run(task: JailTask, stdin?: Readable, frames?: (line: string) => void): Promise<TaskResult> {
    mkdirSync(this.tasksDir, { recursive: true, mode: 0o700 });
    const file = join(this.tasksDir, `${randomUUID()}.json`);
    writeFileSync(file, JSON.stringify(task), { mode: 0o600 });
    try {
      const child = this.spawner("sudo", [this.script, "--task", file], { stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"] });
      if (stdin && child.stdin) stdin.pipe(child.stdin);
      const lines: string[] = [];
      let partial = "";
      const take = (chunk: Buffer) => {
        const parts = (partial + chunk.toString("utf8")).split("\n");
        partial = parts.pop()!.slice(-LINE_MAX);
        for (let i = 0; i < parts.length; i++) parts[i] = parts[i]!.slice(-LINE_MAX);
        lines.push(...parts);
        if (lines.length > LOG_LINES) lines.splice(0, lines.length - LOG_LINES);
      };
      let framed = "";
      const frame = (chunk: Buffer) => {
        const parts = (framed + chunk.toString("utf8")).split("\n");
        framed = parts.pop()!;
        if (framed.length > FRAME_MAX) framed = "";
        for (const part of parts) if (part && part.length <= FRAME_MAX) frames!(part);
      };
      child.stdout?.on("data", frames ? frame : take);
      child.stderr?.on("data", take);
      let timedOut = false;
      const timers: NodeJS.Timeout[] = [];
      const code = await new Promise<number>((resolve) => {
        timers.push(
          setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
            timers.push(setTimeout(() => child.kill("SIGKILL"), 5000));
          }, TASK_TIMEOUT_MS[task.kind]),
        );
        child.on("error", () => resolve(JAIL_FAILED));
        child.on("close", (exit) => resolve(exit ?? JAIL_FAILED));
        // sudo relays the TERM to the task, but a process the task left behind may still hold its output open.
        child.on("exit", () => timedOut && resolve(TIMED_OUT));
      });
      for (const timer of timers) clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (timedOut) lines.push(`the ${task.kind} task did not end within ${TASK_TIMEOUT_MS[task.kind] / 1000} s`);
      if (partial) lines.push(partial);
      return { code, lines: lines.slice(-LOG_LINES) };
    } finally {
      rmSync(file, { force: true });
    }
  }
}
