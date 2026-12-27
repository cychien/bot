import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { anonymousMemory } from "./processes.ts";

export interface Room {
  totalMiB: number;
  availableMiB: number;
}

const MIB = 1024 * 1024;
const POLL_MS = 250;
const LOW_POLL_MS = 50;
const SETTLE_MS = 3_000;

export function balloonMiB(vmstat: string): number {
  const inflated = Number(/^balloon_inflate\s+(\d+)/m.exec(vmstat)?.[1]);
  const deflated = Number(/^balloon_deflate\s+(\d+)/m.exec(vmstat)?.[1]);
  return inflated > deflated ? ((inflated - deflated) * 4) / 1024 : 0;
}

export function machineRoom(meminfo: string, vmstat: string): Room | null {
  const totalMiB = Number(/^MemTotal:\s+(\d+)/m.exec(meminfo)?.[1]) / 1024;
  const available = Number(/^MemAvailable:\s+(\d+)/m.exec(meminfo)?.[1]) / 1024;
  if (!(totalMiB > 0 && available >= 0)) return null;
  return { totalMiB, availableMiB: Math.min(totalMiB, available + balloonMiB(vmstat)) };
}

export function memoryGroups(cgroup: string, mounts: string): string[] {
  const path = /^0::(\/.*)$/m.exec(cgroup)?.[1];
  if (!path || path.split("/").includes("..")) return [];
  for (const line of mounts.split("\n")) {
    if (!line.includes(" - cgroup2 ")) continue;
    const [, , , root, mount] = line.split(" ");
    if (!root || !mount || (root !== "/" && path !== root && !path.startsWith(root + "/"))) continue;
    const groups = [];
    for (let dir = join(mount, path.slice(root.length)); ; dir = dirname(dir)) {
      groups.push(dir);
      if (dir === mount || dir === "/") return groups;
    }
  }
  return [];
}

const read = (path: string) => readFile(path, "utf8").catch(() => "");

export function groupRoom(max: string, current: string, stat: string): Room | null {
  const limit = Number(max);
  const inactive = Number(/^inactive_file (\d+)/m.exec(stat)?.[1]);
  if (!(limit > 0 && Number.isFinite(limit) && current.trim() && Number.isFinite(Number(current) + inactive))) return null;
  return { totalMiB: limit / MIB, availableMiB: Math.max(0, limit - Number(current) + inactive) / MIB };
}

async function groupLimit(dir: string): Promise<Room | null> {
  const max = await read(join(dir, "memory.max"));
  if (!(Number(max) > 0)) return null;
  const [current, stat] = await Promise.all([read(join(dir, "memory.current")), read(join(dir, "memory.stat"))]);
  return groupRoom(max, current, stat);
}

const reserve = (room: Room) => Math.min(room.totalMiB / 6, Math.max(96, room.totalMiB / 16), 512);
const margin = (room: Room) => room.availableMiB / reserve(room);

export function linuxMemory() {
  const groups = Promise.all([read("/proc/self/cgroup"), read("/proc/self/mountinfo")]).then(([path, mounts]) => memoryGroups(path, mounts));
  return async () => {
    const [info, stats, ...limits] = await Promise.all([read("/proc/meminfo"), read("/proc/vmstat"), ...(await groups).map(groupLimit)] as const);
    const rooms = [machineRoom(info, stats), ...limits].filter((room) => room !== null);
    return rooms.sort((a, b) => margin(a) - margin(b))[0] ?? null;
  };
}

export interface MemoryHost {
  conserve(low: boolean): void;
  runningTurns(): Map<number, string>;
  interruptForMemory(turn: string, groups: readonly number[]): boolean;
}

export class MemoryGuard {
  private readonly host: MemoryHost;
  private readonly sample: () => Promise<Room | null>;
  private readonly usage: typeof anonymousMemory;
  private low = false;
  private critical = false;
  private next = 0;
  private closed = false;
  private timer?: NodeJS.Timeout;

  constructor(host: MemoryHost, sample: () => Promise<Room | null>, usage = anonymousMemory) {
    this.host = host;
    this.sample = sample;
    this.usage = usage;
  }

  start(active: () => boolean): void {
    const poll = async () => {
      if (active() || this.low) await this.check().catch(error => console.error("box: memory:", error));
      if (!this.closed) this.timer = setTimeout(poll, this.low && active() ? LOW_POLL_MS : POLL_MS).unref();
    };
    void poll();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  async check(): Promise<void> {
    if (this.closed) return;
    const room = await this.sample();
    if (this.closed) return;
    const left = room ? margin(room) : Infinity;
    this.low = left < (this.low ? 2.5 : 2);
    this.host.conserve(this.low);
    const sustained = this.critical && left < 1;
    this.critical = left < 1;
    if (!room || !sustained || Date.now() < this.next) return;
    const turns = this.host.runningTurns();
    if (!turns.size) return;
    this.next = Date.now() + POLL_MS;
    const sizes = await this.usage([...turns.keys()]);
    const largest = [...sizes].sort((a, b) => b[1].mib - a[1].mib)[0];
    if (!largest || largest[1].mib < reserve(room)) return;
    const turn = turns.get(largest[0]);
    const now = await this.sample();
    if (this.closed || !turn || !now || margin(now) >= 1) {
      this.critical = false;
      return;
    }
    if (!this.host.interruptForMemory(turn, largest[1].groups)) return;
    this.next = Date.now() + SETTLE_MS;
    console.warn(JSON.stringify({ event: "box.memory_pressure", turn, ...now, taskMiB: largest[1].mib }));
  }
}
