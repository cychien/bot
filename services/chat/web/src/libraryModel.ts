import type { LibraryEntry, LibrarySync } from "../../src/clientwire";

export const AGENTS_PATH = "global/AGENTS.md";
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;
const PROSE = /\.(md|markdown|txt)$/i;

export interface Skill {
  bundle: string;
  name: string;
  dir: string;
  files: LibraryEntry[];
}

/** The skills in a tree, by bundle then name, each with its files, SKILL.md first. */
export function skillsOf(files: LibraryEntry[]): Skill[] {
  const byDir = new Map<string, Skill>();
  for (const file of files) {
    const parts = file.path.split("/");
    if (parts[0] !== "skills" || parts.length < 4) continue;
    const dir = parts.slice(0, 3).join("/");
    const skill = byDir.get(dir) ?? { bundle: parts[1]!, name: parts[2]!, dir, files: [] };
    skill.files.push(file);
    byDir.set(dir, skill);
  }
  const skills = [...byDir.values()];
  for (const skill of skills) skill.files.sort((a, b) => order(skill, a.path) - order(skill, b.path) || a.path.localeCompare(b.path));
  return skills.sort((a, b) => a.bundle.localeCompare(b.bundle) || a.name.localeCompare(b.name));
}

const order = (skill: Skill, path: string) => (path === `${skill.dir}/SKILL.md` ? 0 : 1);

export function bundlesOf(skills: Skill[]): string[] {
  return [...new Set(skills.map((s) => s.bundle))].sort();
}

/** Prose is edited in the app's own font; everything else is code, in a monospace one. */
export function isCode(path: string): boolean {
  return !PROSE.test(path);
}

export function relative(skill: Skill, path: string): string {
  return path.slice(skill.dir.length + 1);
}

/** A new file's path inside a skill, or null when it is not one the library takes. */
export function fileInSkill(skill: Skill, name: string): string | null {
  const parts = name.trim().replace(/^\/+/, "").split("/");
  if (!parts.length || !parts.every((p) => SEGMENT.test(p) && p !== "." && p !== ".." && p !== ".git" && p !== "__pycache__")) return null;
  const path = `${skill.dir}/${parts.join("/")}`;
  return path.endsWith(".pyc") ? null : path;
}

export function skillTemplate(name: string, description: string): string {
  const title = name
    .split("-")
    .map((w) => w.slice(0, 1).toUpperCase() + w.slice(1))
    .join(" ");
  return `---\nname: ${name}\ndescription: ${description.trim().replace(/\s+/g, " ")}\n---\n\n# ${title}\n`;
}

/** Where the library screen is: its index, a skill, or one file (`fresh` for one not saved yet). */
export type LibraryPlace = { kind: "index" } | { kind: "skill"; dir: string } | { kind: "file"; path: string; fresh: boolean };

export function libraryPlace(pathname: string, search: string): LibraryPlace | null {
  if (pathname === "/library" || pathname === "/library/") return { kind: "index" };
  if (pathname === "/library/file") {
    const params = new URLSearchParams(search);
    const path = params.get("path");
    return path ? { kind: "file", path, fresh: params.get("new") === "1" } : { kind: "index" };
  }
  const m = /^\/library\/(skills\/[^/]+\/[^/]+)\/?$/.exec(pathname);
  return m ? { kind: "skill", dir: decodeURIComponent(m[1]!) } : pathname.startsWith("/library") ? { kind: "index" } : null;
}

export function libraryUrl(place: LibraryPlace): string {
  if (place.kind === "index") return "/library";
  if (place.kind === "skill") return `/library/${place.dir.split("/").map(encodeURIComponent).join("/")}`;
  return `/library/file?path=${encodeURIComponent(place.path)}${place.fresh ? "&new=1" : ""}`;
}

/** One line on whether the bots hold the last save, or null before any save from the app. */
export function syncSummary(sync: LibrarySync | null): string | null {
  if (!sync?.commit || !sync.bots.length) return null;
  const failed = sync.bots.filter((b) => b.state === "failed").length;
  const pending = sync.bots.filter((b) => b.state === "pending").length;
  if (failed) return `${failed} of ${sync.bots.length} bots could not update`;
  if (pending) return `Updating ${pending} of ${sync.bots.length} bots…`;
  return `Every bot has the latest version`;
}
