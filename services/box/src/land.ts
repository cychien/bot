// The land runner's drain on this Sprite. The Desk sends `land` when the land relay has work for a repository this box
// holds; the box runs `land.py runner drain --events`, which works what the relay's inbox holds and exits. Every land
// rule (clones, fix rounds, leases, the usage limit, the owner's stop) stays in the runner: the box only starts it,
// keeps the Sprite awake while it runs, and carries its owner-visible events to the Desk.
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { BoxFrame, RepoSlug } from "../../chat/src/wire.ts";

export type Landed = Omit<Extract<BoxFrame, { t: "landed" }>, "seq">;

/** How to run the land CLI: the argv before its subcommand, and the runner.json it reads. */
export interface LandSpec {
  command: string[];
  runnerJson: string;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PR = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]{0,9}$/;
const ENDS_WORK = new Set(["fixed", "again", "left", "limited", "no-start", "stopped"]);

/** The repositories runner.json maps, lowercase, for the hello; [] when there is no runner.json or it does not parse. */
export function landRepos(runnerJson: string): RepoSlug[] {
  try {
    const repos = (JSON.parse(readFileSync(runnerJson, "utf8")) as { repos?: unknown }).repos;
    if (typeof repos !== "object" || repos === null || Array.isArray(repos)) return [];
    return [...new Set(Object.keys(repos).filter((r) => REPO.test(r)).map((r) => r.toLowerCase()))].sort();
  } catch {
    return [];
  }
}

/** One line of the drain's stdout as an event for the Desk, or null for anything else. */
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
  return { t: "landed", id: e.id, pr: e.pr, text: e.text, kind: e.kind };
}

export class LandDrain {
  private child: ChildProcess | null = null;
  private again = false;
  /** Pull requests an agent started on and has not ended: what the owner's /stop stops. */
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
    const child = this.spawner(this.spec.command[0]!, [...this.spec.command.slice(1), "runner", "drain", "--events"], {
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

  /** The owner's /stop: the runner's own stop for every pull request an agent works on now. */
  stop(): void {
    for (const pr of this.working) {
      const stopper = this.spawner(this.spec.command[0]!, [...this.spec.command.slice(1), "runner", "stop", pr], { env: this.env, stdio: "ignore" });
      stopper.on("error", (error) => process.stderr.write(`land: runner stop ${pr} failed: ${error.message}\n`));
    }
  }

  /** End the drain and what it started (its own process group), as the box shuts down. */
  shutdown(): void {
    this.again = false;
    const pid = this.child?.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      this.child?.kill("SIGTERM");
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
