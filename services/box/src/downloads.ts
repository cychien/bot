import { readFileSync } from "node:fs";
import { lstat, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { AttachmentRef } from "../../chat/src/wire.ts";
import type { BoxConfig } from "./config.ts";
import { writeAtomic } from "./home.ts";

const DAY = 24 * 60 * 60_000;
const KEEP_BYTES = 256 * 1024 ** 2;

type Copy = { key: string; path: string; stamp: string; size: number; used: number; scope?: string };

async function stamp(path: string): Promise<string | null> {
  const stat = await lstat(path, { bigint: true }).catch(() => null);
  return stat?.isFile() ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : null;
}

export class Downloads {
  private readonly root: string;
  private readonly index: string;
  private readonly copies = new Map<string, Copy>();
  private readonly opening = new Map<string, Promise<string>>();
  private readonly scopes = new Map<AbortSignal, string>();

  constructor(config: Pick<BoxConfig, "project" | "home">) {
    this.root = join(config.project.dir, "attachments");
    this.index = join(config.home, "downloads.json");
    try {
      for (const copy of JSON.parse(readFileSync(this.index, "utf8")) as Copy[]) {
        if (dirname(dirname(copy.path)) === this.root && basename(copy.path) === copy.key.split("/").at(-1)) {
          this.copies.set(copy.scope ? copy.scope + copy.key : copy.key, copy);
        }
      }
    } catch {
      this.copies.clear();
    }
  }

  open(ref: AttachmentRef, download: () => Promise<string>, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    let scope = signal && this.scopes.get(signal);
    if (signal && !scope) {
      scope = crypto.randomUUID();
      this.scopes.set(signal, scope);
      signal.addEventListener("abort", () => {
        this.scopes.delete(signal);
        for (const [id, copy] of this.copies) {
          if (copy.scope === scope) void this.discard(id, copy).catch(() => {});
        }
      }, { once: true });
    }
    const id = scope ? scope + ref.key : ref.key;
    const pending = this.opening.get(id);
    if (pending) return pending;
    const work = this.load(id, ref, download, scope, signal).finally(() => this.opening.delete(id));
    this.opening.set(id, work);
    return work;
  }

  private async unchanged(copy: Copy): Promise<boolean> {
    return !!copy.stamp && (await lstat(this.root).catch(() => null))?.isDirectory() === true &&
      (await lstat(dirname(copy.path)).catch(() => null))?.isDirectory() === true && await stamp(copy.path) === copy.stamp;
  }

  private async load(id: string, ref: AttachmentRef, download: () => Promise<string>, scope?: string, signal?: AbortSignal): Promise<string> {
    const cached = this.copies.get(id);
    if (cached && cached.size === ref.size && await this.unchanged(cached)) {
      cached.used = Date.now();
      this.save();
      return cached.path;
    }
    const path = await download();
    const saved = await stamp(path);
    if (saved) {
      const copy = { key: ref.key, path, stamp: saved, size: ref.size, used: Date.now(), scope };
      this.copies.set(id, copy);
      this.save();
      if (signal?.aborted) await this.discard(id, copy);
    }
    return path;
  }

  private async discard(id: string, copy: Copy, signal?: AbortSignal): Promise<void> {
    const unchanged = await this.unchanged(copy);
    if (signal?.aborted || (signal && this.opening.has(id)) || this.copies.get(id) !== copy) return;
    if (unchanged) {
      await unlink(copy.path);
      await rmdir(dirname(copy.path)).catch(() => {});
    }
    this.copies.delete(id);
    this.save();
  }

  async sweep(signal: AbortSignal, now = Date.now()): Promise<void> {
    let kept = 0;
    const active = new Set(this.scopes.values());
    for (const [id, copy] of [...this.copies].reverse().sort((a, b) => b[1].used - a[1].used)) {
      if (signal.aborted) break;
      if (copy.scope && active.has(copy.scope)) continue;
      if (!copy.scope && now - copy.used < DAY && kept + copy.size <= KEEP_BYTES) {
        kept += copy.size;
        continue;
      }
      await this.discard(id, copy, signal);
    }
  }

  private save(): void {
    writeAtomic(this.index, JSON.stringify([...this.copies.values()]));
  }
}
