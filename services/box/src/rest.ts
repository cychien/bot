// Before the machine sleeps, the box makes sure it can wake quickly. A sleep writes the memory in use to disk, and a wake
// loads all of it before anything runs, so what no program uses is dropped first. What programs use is not: a wake loads
// 100 MB in 0.2 s, but a turn that has to read as much back from the network disk, a piece at a time, takes seconds. A
// sleep also needs as much free memory as is in use, or it drops some of that itself.
import { execFile } from "node:child_process";
import { open, readFile, readdir, unlink } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { programFiles } from "./processes.ts";
import { readAhead } from "./readahead.ts";

const LOOK_MS = 20;
/** A harness that is still starting gets this long: one that slept halfway takes far longer once awake. */
const START_MS = 8_000;
const DROP_MS = 5_000;
/** What was written goes to the disk first, or it could not be dropped. */
const CLEAR_MS = 10_000;
/** The platform looks at a machine's memory every few seconds. */
const ROOM_MS = 5_000;
/** Nothing sent or received on a connection for this long: whatever was asked there has its answer. */
const QUIET_MS = 1_000;
const ANSWERS_MS = 3_000;
/** The platform lends a machine little more memory than it uses, and gives gigabytes once less than half a gigabyte is
 * left. */
const SCARCE_MB = 440;
/** Files that no program runs from stay up to this much. The next turn reads the small ones among them again, such as
 * its skills. More would keep the platform from lending: it counts them as memory the machine could free. */
const SPARE_MB = 128;
/** What opens a connection first reads all of these, one after another, which takes four seconds from the disk. */
const CERTIFICATES = "/etc/ssl/certs";
const MARGIN_MB = 512;
const CHUNK_MB = 16;
const BALLAST = `/dev/shm/box-ballast-${process.pid}`;

export interface Memory {
  free: number;
  available: number;
  used: number;
  /** Of files. */
  files: number;
  /** Of files a running program is mapped from. */
  mapped: number;
}

const table = (text: string) => new Map(text.split("\n").map((line) => line.split(/:?\s+/)).map(([name, value]) => [name, Number(value)]));

/** In MB, or null where no balloon lends the machine its memory. */
export function memoryOf(meminfo: string, vmstat: string): Memory | null {
  const [info, stat] = [table(meminfo), table(vmstat)];
  const mb = (name: string) => info.get(name)! / 1024;
  const lentOut = ((stat.get("balloon_inflate")! - stat.get("balloon_deflate")!) * 4) / 1024;
  const [free, available] = [mb("MemFree"), mb("MemAvailable")];
  const used = mb("MemTotal") - lentOut - free;
  const [files, mapped] = [mb("Active(file)") + mb("Inactive(file)"), mb("Mapped")];
  return lentOut > 0 && Number.isFinite(used + available + files + mapped) ? { free, available, used, files, mapped } : null;
}

const readMemory = async (): Promise<Memory | null> =>
  Promise.all([readFile("/proc/meminfo", "utf8"), readFile("/proc/vmstat", "utf8")]).then(([m, v]) => memoryOf(m, v), () => null);

export interface Ballast {
  add(): Promise<void>;
  drop(): Promise<void>;
}

async function ballast(): Promise<Ballast> {
  const file = await open(BALLAST, "w");
  await unlink(BALLAST);
  const chunk = Buffer.alloc(CHUNK_MB * 1024 * 1024);
  return { add: async () => void (await file.write(chunk)), drop: () => file.close() };
}

/** Has the platform lend the machine enough memory for a sleep to keep all that is in use, by taking some for a moment:
 * never so much that the kernel has to find some, since it would take what the programs use too. */
export async function makeRoom(signal: AbortSignal, memory = readMemory, take: () => Promise<Ballast> = ballast): Promise<void> {
  const until = Date.now() + ROOM_MS;
  let held: Ballast | null = null;
  try {
    while (!signal.aborted && Date.now() < until) {
      const now = await memory();
      if (!now || now.free >= now.used + MARGIN_MB) return;
      if (now.available > SCARCE_MB) await (held ??= await take()).add();
      else await delay(LOOK_MS);
    }
  } finally {
    await held?.drop();
  }
}

/** Has Node give back what this process no longer needs, which can be a third of all it holds. Node does so by itself only
 * after more idle seconds than a machine gets before its sleep. */
export async function giveBack(): Promise<void> {
  const session = new Session();
  session.connect();
  await session.post("HeapProfiler.collectGarbage");
  session.disconnect();
}

const run = (program: string, args: string[], timeout: number) =>
  new Promise<void>((done) => void execFile(program, args, { timeout }, () => done()));

/** Drops from memory what of `files` no running program has mapped. The kernel reads a program's file 2 MB at a time,
 * much of it for nothing. */
export async function dropUnused(files: readonly string[]): Promise<void> {
  await Promise.all(files.map((file) => run("dd", [`if=${file}`, "iflag=nocache", "count=0"], DROP_MS)));
}

const clearFiles = () => run("sudo", ["-n", "sh", "-c", "sync; echo 1 > /proc/sys/vm/drop_caches"], CLEAR_MS);

/** Drops from memory every file that no running program has mapped, where they are many. */
export async function dropSpare(memory = readMemory, clear = clearFiles): Promise<void> {
  const now = await memory();
  if (now && now.files - now.mapped > SPARE_MB) await clear();
}

/** Brings the small files the next turn reads, the harnesses' own `reads` among them, back into memory. */
export async function readBack(reads: readonly string[], certificates = CERTIFICATES, read = readAhead): Promise<void> {
  const names = await readdir(certificates).catch(() => []);
  await read([...names.map((name) => join(certificates, name)), ...reads], true);
}

const connections = () =>
  new Promise<string>((done) => void execFile("ss", ["-HtnpiO", "state", "established", "( dport = :443 )"], { timeout: DROP_MS }, (_error, listed) => done(listed)));
const endConnection = (from: string, to: string) => run("sudo", ["-n", "ss", "-K", "-tn", "src", from, "dst", to], DROP_MS);

/** For how long nothing went through a listed connection. */
const quietFor = (line: string) => Math.min(...["lastsnd", "lastrcv"].map((last) => Number(line.split(` ${last}:`)[1]?.split(" ")[0] ?? QUIET_MS)));

/** Lets the process `pid` finish what it asks other machines, then ends the connections it leaves open: after a long sleep,
 * whatever it asks first on one would fail. For a launcher from before `freshFetch`, as no release replaces the launcher. */
export async function endConnections(pid: number, signal: AbortSignal, list = connections, end = endConnection): Promise<void> {
  const until = Date.now() + ANSWERS_MS;
  while (!signal.aborted) {
    const open = (await list()).split("\n").filter((line) => line.includes(`pid=${pid},`));
    const quiet = open.filter((line) => quietFor(line) >= QUIET_MS);
    await Promise.all(quiet.map((line) => {
      const [, , from, to] = line.trim().split(/\s+/);
      return end(from!, to!);
    }));
    const left = until - Date.now();
    if (quiet.length === open.length || left <= 0) return;
    await delay(Math.min(left, QUIET_MS - Math.min(...open.map(quietFor))), undefined, { signal }).catch(() => {});
  }
}

export interface Harnesses {
  /** Whether one still starts. */
  starting(): boolean;
  /** The files that one goes through a piece at a time. */
  reads(): Promise<string[]>;
  /** The large ones among them, which only one that starts goes through. */
  bulky(): Promise<string[]>;
}

const STEPS = { giveBack, programFiles, drop: dropUnused, dropSpare: () => dropSpare(), readBack: (reads: readonly string[]) => readBack(reads), makeRoom: (signal: AbortSignal) => makeRoom(signal) };

/** Every harness started, nothing in memory for nothing, what the next turn reads there, and room for all of it. Ends at
 * once when `signal` says work came. */
export async function getReady(harnesses: Harnesses, signal: AbortSignal, steps = STEPS): Promise<void> {
  const until = Date.now() + START_MS;
  while (harnesses.starting() && !signal.aborted && Date.now() < until) await delay(LOOK_MS);
  try {
    if (!signal.aborted) await steps.giveBack();
    if (!signal.aborted) await steps.drop((await Promise.all([steps.programFiles(), harnesses.bulky()])).flat());
    if (!signal.aborted) await steps.dropSpare();
    if (!signal.aborted) await steps.readBack(await harnesses.reads());
    if (!signal.aborted) await steps.makeRoom(signal);
  } catch (error) {
    console.error("box: rest:", error);
  }
}
