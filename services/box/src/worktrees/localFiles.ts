// The files git ignores that an app needs to run, which a new worktree lacks: those .worktreeinclude names, in the syntax
// of .gitignore, as Claude Code, Codex and Orca read it, or else its environment files.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { cp, lstat, opendir, readFile, stat } from "node:fs/promises";
import { basename, join, matchesGlob, relative } from "node:path";
import type { Git } from "./git.ts";
import { linkedGitDir } from "./record.ts";

const INCLUDE = ".worktreeinclude";
const ENVIRONMENT = /^(?:\.env(?:rc|\..+)?|\.dev\.vars(?:\..+)?)$/;
/** A folder with more files than this holds packages or a build, which can be made again. */
const FILES_COMPARED = 1000;

interface Rule {
  keep: boolean;
  glob: string;
  /** The path it names, for one without wildcards from the top folder. */
  path: string | null;
}

function rulesOf(include: string): Rule[] {
  return include.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#")).map((line) => {
    const body = line.replace(/^!/, "").replace(/\/$/, "");
    const anchored = body.includes("/");
    const path = body.replace(/^\//, "");
    return { keep: !line.startsWith("!"), glob: anchored ? path : `**/${path}`, path: anchored && !/[*?[\]{}]/.test(path) ? path : null };
  });
}

function wanted(rules: Rule[], path: string): boolean {
  const last = rules.findLast(({ glob }) => matchesGlob(path, glob) || matchesGlob(path, `${glob}/**`));
  return last?.keep ?? false;
}

/** The files and whole folders below `dir` that go along, as paths from it. That of a folder ends in a slash. */
export async function localFiles(git: Git, dir: string): Promise<string[]> {
  const listed = await git(dir, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]);
  const ignored = listed.out.split("\0").filter((path) => path && existsSync(join(dir, path)));
  const include = join(dir, INCLUDE);
  if (!existsSync(include)) return ignored.filter((path) => ENVIRONMENT.test(basename(path)) && !path.endsWith("/"));
  const rules = rulesOf(readFileSync(include, "utf8"));
  const folders = ignored.filter((path) => path.endsWith("/"));
  // A folder that is ignored as a whole is listed by its name alone.
  const inside = rules.flatMap(({ keep, path }) => (keep && path && folders.some((folder) => path.startsWith(folder)) && existsSync(join(dir, path)) ? [path] : []));
  return [...new Set([...ignored.filter((path) => wanted(rules, path.replace(/\/$/, ""))), ...inside])];
}

/** Those of `paths` that git ignores in `dir`, so that no commit there takes them along. */
export async function ignoredIn(git: Git, dir: string, paths: string[]): Promise<string[]> {
  if (!paths.length) return [];
  const ignored = (await git(dir, ["-c", "core.quotePath=false", "check-ignore", "--", ...paths])).out.split("\n");
  return paths.filter((path) => ignored.includes(path));
}

/** Copies what `from` has of them, so a change in one folder stays there. The links inside a folder stay links. A worktree
 * inside one is left out: a copy of it would share the state of the original. */
export async function copyLocal(from: string, to: string, path: string): Promise<void> {
  const links = (await lstat(join(from, path))).isDirectory() ? { verbatimSymlinks: true } : { dereference: true };
  await cp(join(from, path), join(to, path), { ...links, recursive: true, preserveTimestamps: true, filter: (source) => linkedGitDir(source) === null });
}

/** Tells one state of a file or folder from another: a file by what is in it, a folder by the sizes and times of its files.
 * One with too many files has a single state. Null for what cannot be read. */
export async function digestOf(path: string): Promise<string | null> {
  const hash = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
  try {
    if ((await stat(path)).isFile()) return hash(await readFile(path));
    const files: string[] = [];
    for await (const entry of await opendir(path, { recursive: true })) {
      if (!entry.isDirectory() && files.push(join(entry.parentPath, entry.name)) > FILES_COMPARED) return "large";
    }
    const states = await Promise.all(files.sort().map(async (file) => {
      const { size, mtimeMs } = await lstat(file);
      return [relative(path, file), size, Math.floor(mtimeMs)];
    }));
    return hash(JSON.stringify(states));
  } catch {
    return null;
  }
}
