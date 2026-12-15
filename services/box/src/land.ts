// Every land rule stays in the Python runner: the box only starts its drain, keeps the Sprite awake while it runs, and
// carries its events to the Desk.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { BoxFrame, RepoSlug } from "../../chat/src/wire.ts";

export type Landed = Omit<Extract<BoxFrame, { t: "landed" }>, "seq">;

export interface LandSpec {
  command: string[];
  runnerJson: string;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PR = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]{0,9}$/;
const ENDS_WORK = new Set(["fixed", "again", "left", "limited", "no-start", "stopped", "interrupted"]);
/** The relay's and the Desk's cap on the repositories one runner names. */
const REPOS_LIMIT = 50;
/** How long the box's shutdown waits for a halted drain to end its agents and report them. */
const SHUTDOWN_MS = 30_000;

/** The repositories runner.json maps, lowercase, for the hello; [] when there is no runner.json or it does not parse. */
export function landRepos(runnerJson: string): RepoSlug[] {
  try {
    const repos = (JSON.parse(readFileSync(runnerJson, "utf8")) as { repos?: unknown }).repos;
    if (typeof repos !== "object" || repos === null || Array.isArray(repos)) return [];
    const slugs = [...new Set(Object.keys(repos).filter((r) => REPO.test(r)).map((r) => r.toLowerCase()))].sort();
    return slugs.length > REPOS_LIMIT ? [] : slugs;
  } catch {
    return [];
  }
}

export function landEvent(line: string): (Landed & { kind: string }) | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const e = (parsed as { land?: Record<string, unknown> } | null)?.land;
  if (!e || typeof e.id !== "string" || e.id === "" || typeof e.kind !== "string" || typeof e.pr !== "string" || !PR.test(e.pr)) return null;
  if (typeof e.text !== "string" || e.text === "") return null;
  if (e.session !== undefined && (typeof e.session !== "string" || e.session === "")) return null;
  return { t: "landed", id: e.id, pr: e.pr, text: e.text, kind: e.kind, ...(e.session === undefined ? {} : { session: e.session }) };
}

export class LandDrain {
  private child: ChildProcess | null = null;
  private again = false;
  /** Pull requests an agent started on and has not ended: what the owner's Stop stops. */
  private readonly working = new Set<string>();
  private quietSince: number;
  private readonly spec: LandSpec;
  private readonly emit: (frame: Landed) => void;
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawner: typeof spawn;
  private readonly now: () => number;

  constructor(spec: LandSpec, emit: (frame: Landed) => void, env: NodeJS.ProcessEnv = process.env, spawner: typeof spawn = spawn, now: () => number = Date.now) {
    this.spec = spec;
    this.emit = emit;
    this.env = env;
    this.spawner = spawner;
    this.now = now;
    this.quietSince = now();
  }

  busy(): boolean {
    return this.child !== null;
  }

  lastActivity(): number {
    return this.child !== null ? this.now() : this.quietSince;
  }

  /** The Desk's `land`: start a drain, or, while one runs, one more after it, since it may have looked before this work came. */
  run(): void {
    if (this.child !== null) {
      this.again = true;
      return;
    }
    this.start(["runner", "drain", "--events"]);
  }

  /** At the box's start: closed pull requests lose their previews (`runner sweep`), counted as busy so the keep-awake
   * lease covers it. A drain running now ends with a sweep of its own; one asked for meanwhile runs after it. */
  sweep(): void {
    if (this.child !== null || !existsSync(this.spec.runnerJson)) return;
    this.start(["runner", "sweep"]);
  }

  private start(verb: string[]): void {
    const child = this.spawner(this.spec.command[0]!, [...this.spec.command.slice(1), ...verb], {
      env: this.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    this.child = child;
    child.stderr?.on("data", (chunk) => process.stderr.write(`land: ${chunk}`));
    createInterface({ input: child.stdout! }).on("line", (line) => this.line(line));
    child.on("error", (error) => {
      process.stderr.write(`land: the drain could not start: ${error.message}\n`);
      this.ended(child);
    });
    child.on("exit", () => this.ended(child));
  }

  /** The owner's Stop: the runner's own stop for every pull request an agent works on now. */
  stop(): void {
    for (const pr of this.working) {
      const stopper = this.spawner(this.spec.command[0]!, [...this.spec.command.slice(1), "runner", "stop", pr], { env: this.env, stdio: "ignore" });
      stopper.on("error", (error) => process.stderr.write(`land: runner stop ${pr} failed: ${error.message}\n`));
    }
  }

  /** As the box shuts down: SIGTERM halts the drain, which ends its agents and reports them; what is left of its
   * process group after `waitMs` is killed. */
  async shutdown(waitMs = SHUTDOWN_MS): Promise<void> {
    this.again = false;
    const child = this.child;
    if (child === null || child.pid === undefined) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([exited, new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
    clearTimeout(timer);
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // the group is gone
    }
  }

  private line(line: string): void {
    const event = landEvent(line);
    if (!event) return;
    if (event.kind === "started") this.working.add(event.pr);
    else if (ENDS_WORK.has(event.kind)) this.working.delete(event.pr);
    const { kind: _, ...frame } = event;
    this.emit(frame);
  }

  private ended(child: ChildProcess): void {
    if (this.child !== child) return;
    this.child = null;
    this.working.clear();
    this.quietSince = this.now();
    if (this.again) {
      this.again = false;
      this.run();
    }
  }
}
