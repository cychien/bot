import { lstatSync, mkdirSync, readlinkSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { CLIS, type Cli } from "./release.ts";

/** Points `claude` and `codex` in a shell at the versions the box runs. The machine's image has its own, which no
 * release updates, and `~/.local/bin` comes before it on the PATH. A file the owner put there stays. */
export function linkShellClis(home: string, runtime: string, paths: Record<Cli, string>): void {
  const bin = join(home, ".local", "bin");
  const ours = (path: string) => path.startsWith(runtime + "/");
  for (const id of CLIS) {
    if (!ours(paths[id])) continue;
    const link = join(bin, id);
    try {
      const there = lstatSync(link, { throwIfNoEntry: false });
      const target = there?.isSymbolicLink() ? readlinkSync(link) : null;
      if (target === paths[id] || (there && !(target && ours(target)))) continue;
      mkdirSync(bin, { recursive: true });
      rmSync(link + ".next", { force: true });
      symlinkSync(paths[id], link + ".next");
      renameSync(link + ".next", link);
    } catch (error) {
      console.error(`box: could not point ${id} in the shell at ${paths[id]}:`, (error as Error).message);
    }
  }
}
