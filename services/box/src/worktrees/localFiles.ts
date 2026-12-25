// The files git ignores that an app needs to run, which a new worktree lacks: those .worktreeinclude names, in the syntax
// of .gitignore, as Claude Code, Codex and Orca read it, or else its environment files.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { cp, readFile, stat } from "node:fs/promises";
import { basename, join, matchesGlob } from "node:path";
import type { Git } from "./git.ts";

const INCLUDE = ".worktreeinclude";
const ENVIRONMENT = /^(?:\.env(?:rc|\..+)?|\.dev\.vars(?:\..+)?)$/;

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

/** The files and whole folders below `dir` that go along, as paths from it. */
export async function localFiles(git: Git, dir: string): Promise<string[]> {
  const listed = await git(dir, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]);
  const ignored = listed.out.split("\0").filter(Boolean);
  const include = join(dir, INCLUDE);
  if (!existsSync(include)) return ignored.filter((path) => ENVIRONMENT.test(basename(path)) && !path.endsWith("/"));
  const rules = rulesOf(readFileSync(include, "utf8"));
  const folders = ignored.filter((path) => path.endsWith("/"));
  // A folder that is ignored as a whole is listed by its name alone.
  const inside = rules.flatMap(({ keep, path }) => (keep && path && folders.some((folder) => path.startsWith(folder)) && existsSync(join(dir, path)) ? [path] : []));
  return [...new Set([...ignored.map((path) => path.replace(/\/$/, "")).filter((path) => wanted(rules, path)), ...inside])];
}

/** Copies what `from` has of them, so a change in one folder stays there. */
export async function copyLocal(from: string, to: string, path: string): Promise<void> {
  await cp(join(from, path), join(to, path), { recursive: true, dereference: true, preserveTimestamps: true });
}

/** The file's SHA-256, or null for a folder and for no file. */
export async function digestOf(path: string): Promise<string | null> {
  try {
    return (await stat(path)).isFile() ? createHash("sha256").update(await readFile(path)).digest("hex") : null;
  } catch {
    return null;
  }
}
