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
export const LOG_LINES = 40;
/** Where jail.sh binds this folder read-only before it hides /home/sprite: the jailed side's only code. */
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
  | { v: typeof SPEC_VERSION; kind: "has"; service: ServiceName; head: string };

export type JailSpec = ServeSpec | JailTask;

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

  async run(task: JailTask, stdin?: Readable): Promise<TaskResult> {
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
        partial = parts.pop()!;
        lines.push(...parts);
        if (lines.length > LOG_LINES) lines.splice(0, lines.length - LOG_LINES);
      };
      child.stdout?.on("data", take);
      child.stderr?.on("data", take);
      const code = await new Promise<number>((resolve) => {
        child.on("error", () => resolve(JAIL_FAILED));
        child.on("close", (exit) => resolve(exit ?? JAIL_FAILED));
      });
      if (partial) lines.push(partial);
      return { code, lines: lines.slice(-LOG_LINES) };
    } finally {
      rmSync(file, { force: true });
    }
  }
}
