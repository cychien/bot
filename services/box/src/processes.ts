// The programs that run on this machine, as Linux tells of them. Elsewhere there are none to be seen.
import { readFile, readdir, readlink, stat } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";

const KERNEL_THREAD = 0x200000;

export interface Program {
  pid: number;
  parent: number;
  user: number;
  /** In clock ticks since the machine started. */
  startedAt: number;
}

const pids = async () => (await readdir("/proc").catch(() => [])).filter((name) => /^\d+$/.test(name));

/** Null for the kernel's own, and for one that ended and only waits to be reaped. */
export function programOf(status: string, user: number): Program | null {
  const fields = status.slice(status.lastIndexOf(")") + 2).split(" ");
  const field = (inManual: number) => fields[inManual - 3]!;
  if (field(3) === "Z" || Number(field(9)) & KERNEL_THREAD) return null;
  return { pid: Number.parseInt(status, 10), parent: Number(field(4)), user, startedAt: Number(field(22)) };
}

async function running(): Promise<Program[]> {
  const all = await Promise.all((await pids()).map(async (pid) => {
    try {
      const [status, { uid }] = await Promise.all([readFile(`/proc/${pid}/stat`, "utf8"), stat(`/proc/${pid}`)]);
      return programOf(status, uid);
    } catch {
      return null;
    }
  }));
  return all.filter((program) => program !== null);
}

/** Whether a restart of the machine would end nothing for good: all that runs is the box, whatever started it, its
 * `harnesses`, and the system, which was there before them. */
export function restartable(all: readonly Program[], box: number, harnesses: readonly number[]): boolean {
  const self = all.find(({ pid }) => pid === box);
  if (!self) return false;
  const first = all.find(({ pid }) => pid === self.parent && pid !== 1) ?? self;
  const own = new Set([box, first.pid, ...harnesses]);
  return all.every(({ pid, user, startedAt }) => own.has(pid) || (user !== self.user && startedAt <= first.startedAt));
}

/** Files in shared memory would be gone too. */
const sharedFiles = async () => (await readdir("/dev/shm").catch(() => [])).length;

export const mayRestart = async (harnesses: readonly number[]) => (await sharedFiles()) === 0 && restartable(await running(), process.pid, harnesses);

const ENDS_WITHIN_MS = 3_000;

/** Ends the programs that run in `folder`, the hard way for one that does not end when asked. */
export async function endProgramsIn(folder: string): Promise<void> {
  const inside = async () => {
    const found = await Promise.all((await pids()).map(async (pid) => {
      const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => "");
      return cwd === folder || cwd.startsWith(`${folder}/`) ? [Number(pid)] : [];
    }));
    return found.flat();
  };
  const send = (signal: NodeJS.Signals, to: number[]) => to.forEach((pid) => {
    try {
      process.kill(pid, signal);
    } catch {}
  });
  send("SIGTERM", await inside());
  const until = Date.now() + ENDS_WITHIN_MS;
  while ((await inside()).length && Date.now() < until) await setTimeout(100);
  send("SIGKILL", await inside());
}

/** The files of the programs that run. */
export async function programFiles(): Promise<string[]> {
  const files = await Promise.all((await pids()).map((pid) => readlink(`/proc/${pid}/exe`).catch(() => null)));
  return [...new Set(files)].filter((file) => file !== null);
}
