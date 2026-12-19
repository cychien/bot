// A background subagent or shell runs after the turn that started it ended, where no Desk turn holds the Sprite awake.
// Claude Code says which of the lead's background tasks still run (background_tasks_changed). While one that is not a
// sentinel makes progress the Sprite stays awake; once none has made progress for `stuckMs` it may sleep, which bounds
// what a job that hangs can cost. A sentinel only waits on something outside this machine, so it never holds the Sprite.
import { readdirSync, readFileSync } from "node:fs";
import type { StreamMessage } from "./claude.ts";

const SENTINEL = /sentinel\.py/;
export const CPU_EVERY_MS = 30_000;
/** 2% of one core over CPU_EVERY_MS at Linux's 100 ticks a second: a build or a test run uses far more, and an idle
 * server's timers far less, so only real work counts as progress. */
export const CPU_FLOOR_TICKS = 60;

/** CPU ticks the processes under `root` used, leaving out `root` itself (Claude Code keeps busy with its own timers and
 * connections even while nothing runs) and sentinels; null where /proc cannot be read. */
export function treeTicks(root: number, proc = "/proc"): number | null {
  const rows = new Map<number, { parent: number; ticks: number; command: string }>();
  let names: string[];
  try {
    names = readdirSync(proc);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`${proc}/${name}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const command = readFileSync(`${proc}/${name}/cmdline`, "utf8").replaceAll("\0", " ");
      rows.set(Number(name), { parent: Number(fields[1]), ticks: Number(fields[11]) + Number(fields[12]), command });
    } catch {
      // the process ended while it was read
    }
  }
  if (!rows.has(root)) return null;
  const children = new Map<number, number[]>();
  for (const [pid, row] of rows) children.set(row.parent, [...(children.get(row.parent) ?? []), pid]);
  let ticks = 0;
  const walk = (pid: number) => {
    const row = rows.get(pid)!;
    if (SENTINEL.test(row.command)) return;
    ticks += row.ticks;
    for (const child of children.get(pid) ?? []) walk(child);
  };
  for (const child of children.get(root) ?? []) walk(child);
  return ticks;
}

export class Background {
  private readonly commands = new Map<string, string>();
  private readonly sentinels = new Set<string>();
  private running: string[] = [];
  private awaitingResult = false;
  private progressAt: number;
  private ticks: number | null = null;
  private sampledAt = -Infinity;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
    this.progressAt = now();
  }

  /** Every stdout line of the process: output is progress, and the task events say what runs. */
  see(message: StreamMessage | null): void {
    this.progressAt = this.now();
    if (message?.type === "assistant") {
      for (const block of message.content) {
        if (block.type !== "tool_use" || !block.id || block.name !== "Bash") continue;
        const command = (block.input as { command?: unknown } | null)?.command;
        if (typeof command === "string") this.commands.set(block.id, command);
      }
    } else if (message?.type === "task") {
      if (message.toolUseId && SENTINEL.test(this.commands.get(message.toolUseId) ?? "")) this.sentinels.add(message.id);
    } else if (message?.type === "tasks") {
      if (this.running.some((id) => !message.tasks.includes(id))) this.awaitingResult = true;
      this.running = message.tasks;
    } else if (message?.type === "result") {
      this.awaitingResult = false;
    }
  }

  /** Sleep may suspend a sentinel. A restart would lose it or its final result. */
  pending(): boolean {
    return this.awaitingResult || this.running.length > 0;
  }

  working(): boolean {
    return this.running.some((task) => !this.sentinels.has(task));
  }

  /** Whether the Sprite stays awake for this process: a task that is not a sentinel runs and something made progress in
   * the last `stuckMs`, its output or at least CPU_FLOOR_TICKS of CPU its processes used, read at most every CPU_EVERY_MS. */
  holds(root: number | undefined, stuckMs: number, ticks: (root: number) => number | null = treeTicks): boolean {
    if (!this.working()) return false;
    const now = this.now();
    if (root !== undefined && now - this.sampledAt >= CPU_EVERY_MS) {
      this.sampledAt = now;
      const used = ticks(root);
      if (used !== null && this.ticks !== null && used - this.ticks >= CPU_FLOOR_TICKS) this.progressAt = now;
      this.ticks = used;
    }
    return now - this.progressAt < stuckMs;
  }
}
