export type SkillFile = { path: string; text: string };
export type Skill = { enabled?: boolean; description: string; files: SkillFile[] };

export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const MAX_SKILL_FILES = 40;
export const MAX_SKILL_BYTES = 400_000;

export function safePath(path: string) {
  return path.length <= 240 && path.split("/").every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/.test(part));
}

export function conflictingPath(paths: Iterable<string>, candidate: string): string | undefined {
  const name = candidate.toLowerCase();
  for (const path of paths) {
    const other = path.toLowerCase();
    if (other === name || other.startsWith(name + "/") || name.startsWith(other + "/")) return path;
  }
}

export function frontmatter(source: string) {
  return source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
}

export function parseSkill(input: unknown): Skill | string {
  if (!Array.isArray(input) || !input.length || input.length > MAX_SKILL_FILES) return "A skill needs 1 to 40 files.";
  const files: SkillFile[] = [];
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const file of input) {
    if (!file || typeof file !== "object" || Array.isArray(file) || typeof file.path !== "string" || !safePath(file.path) || typeof file.text !== "string") return "Invalid skill file.";
    const { path, text } = file;
    if (conflictingPath(files.map(f => f.path), path)) return "Conflicting file names.";
    bytes += encoder.encode(text).length;
    if (bytes > MAX_SKILL_BYTES) return "A skill cannot exceed 400,000 bytes.";
    files.push({ path, text });
  }
  const source = files.find(f => f.path === "SKILL.md")?.text ?? "";
  const description = frontmatter(source)?.match(/^description:[ \t]*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
  if (!description) return "Add a description to the SKILL.md frontmatter.";
  return { files, description };
}
