// `~/.agents/preview/`: the only reader and writer of preview state.
//   <service>.json          what `up` last proved healthy (the shape spec.md names)
//   launch/<service>.json   what the service's next start runs: the jail's only input besides its argv (mode 600)
//   tasks/                  one-shot specs for jailed tasks
//   ports/<service>         its reserved port pair
//   locks/, ports.lock      one up or down per service; one port pick at a time
import type { ServeSpec } from "./jail.ts";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseService, type ServiceName } from "./names.ts";

export const PORT_FIRST = 4100;
export const PORT_LAST = 4998;

export interface PreviewState {
  repo: string;
  slug?: string;
  pr: number | null;
  target: string;
  head: string;
  port: number;
  url: string;
  booted_at: string;
  /** The app's folder that a draft shows. */
  folder?: string;
}

export class StateError extends Error {}

export class StateDir {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  get tasksDir(): string {
    return join(this.root, "tasks");
  }

  read(service: ServiceName): PreviewState | null {
    return readJson(join(this.root, `${service}.json`)) as PreviewState | null;
  }

  list(): { service: ServiceName; state: PreviewState }[] {
    return names(this.root, ".json").flatMap((service) => {
      const state = this.read(service);
      return state ? [{ service, state }] : [];
    });
  }

  write(service: ServiceName, state: PreviewState): void {
    writeAtomic(join(this.root, `${service}.json`), state);
  }

  launch(service: ServiceName): ServeSpec | null {
    return readJson(join(this.root, "launch", `${service}.json`)) as ServeSpec | null;
  }

  launches(): ServeSpec[] {
    return names(join(this.root, "launch"), ".json").flatMap((service) => this.launch(service) ?? []);
  }

  /** Replaces the launch spec atomically and returns the one it replaced, which `up` puts back when the new head fails. */
  writeLaunch(spec: ServeSpec): ServeSpec | null {
    const previous = this.launch(spec.service);
    writeAtomic(join(this.root, "launch", `${spec.service}.json`), spec);
    return previous;
  }

  removeLaunch(service: ServiceName): void {
    rmSync(join(this.root, "launch", `${service}.json`), { force: true });
  }

  remove(service: ServiceName): void {
    rmSync(join(this.root, `${service}.json`), { force: true });
    this.removeLaunch(service);
    rmSync(join(this.root, "ports", service), { force: true });
  }

  /** The service's port pair (front on it, the app on the next), reserved under a lock the first time and kept for its
   * life, so two targets booting at once never share one and its registration never changes. */
  port(service: ServiceName): number {
    const release = holdLock(join(this.root, "ports.lock"));
    try {
      const reserved = new Map(names(join(this.root, "ports"), "").map((name) => [name as string, Number(readFileSync(join(this.root, "ports", name), "utf8"))]));
      const own = reserved.get(service);
      if (own !== undefined) return own;
      const taken = new Set([...reserved.values(), ...this.launches().map((l) => l.port), ...this.list().map((s) => s.state.port)]);
      for (let port = PORT_FIRST; port <= PORT_LAST; port += 2) {
        if (taken.has(port)) continue;
        mkdirSync(join(this.root, "ports"), { recursive: true, mode: 0o700 });
        writeFileSync(join(this.root, "ports", service), String(port), { mode: 0o600 });
        return port;
      }
      throw new StateError(`no free port pair between ${PORT_FIRST} and ${PORT_LAST}: take a preview down first`);
    } finally {
      release();
    }
  }

  /** One `up` or `down` per service at a time; a lock whose holder is dead is taken over. */
  lock(service: ServiceName): () => void {
    return holdLock(join(this.root, "locks", `${service}.lock`));
  }
}

export const LOCK_WAIT_MS = 10 * 60_000;

/** A lock file holding its owner's pid, created exclusively. */
export function holdLock(path: string, waitMs = LOCK_WAIT_MS, now: () => number = Date.now): () => void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const until = now() + waitMs;
  for (;;) {
    const claim = `${path}.${process.pid}.${randomUUID()}`;
    writeFileSync(claim, String(process.pid), { mode: 0o600 });
    try {
      linkSync(claim, path);
      return () => rmSync(path, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      rmSync(claim, { force: true });
    }
    let holder: number;
    try {
      holder = Number(readFileSync(path, "utf8"));
    } catch {
      continue;
    }
    if (!alive(holder)) {
      takeOver(path, holder);
      continue;
    }
    if (now() > until) throw new StateError(`${path} is held by pid ${holder}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}

/** Removes a dead holder's lock only if it still names that holder, so two waiters cannot remove a third's new lock. */
function takeOver(path: string, holder: number): void {
  const aside = `${path}.dead.${randomUUID()}`;
  try {
    renameSync(path, aside);
  } catch {
    return;
  }
  if (Number(readFileSync(aside, "utf8")) === holder) rmSync(aside, { force: true });
  else {
    try {
      linkSync(aside, path);
    } catch {}
    rmSync(aside, { force: true });
  }
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function names(dir: string, suffix: string): ServiceName[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const stems = entries.filter((name) => name.endsWith(suffix)).map((name) => name.slice(0, name.length - suffix.length));
  return stems.filter((stem) => parseService(stem)).map((stem) => stem as ServiceName).sort();
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new StateError(`${path}: ${(error as Error).message}`);
  }
}

function writeAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}
