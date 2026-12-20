import { conflictingPath, frontmatter, MAX_SKILL_BYTES, MAX_SKILL_FILES, safePath, type SkillFile } from "../../src/skill";

type Source = { name: string; size: number; webkitRelativePath?: string; arrayBuffer(): Promise<ArrayBuffer> };
const MAX_ARCHIVE_BYTES = 2_000_000;
const AGENT_POLICY = "agents/openai.yaml";

export function editableSkillFiles(files: readonly SkillFile[]): SkillFile[] {
  return files.filter(file => file.path !== AGENT_POLICY);
}

function include(path: string) {
  return !path.endsWith("/") && !path.startsWith("__MACOSX/") && !/(^|\/)(\.DS_Store|\._[^/]*)$/.test(path);
}

function decode(path: string, data: Uint8Array): SkillFile {
  const invalid = new Error(`${path} must be a UTF-8 text file.`);
  if (data.includes(0)) throw invalid;
  try {
    return { path, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data) };
  } catch {
    throw invalid;
  }
}

export function filePathProblem(path: string, paths: readonly string[]): string | null {
  if (path === AGENT_POLICY) return "This path is reserved for Codex settings. Choose another path.";
  if (path.length > 240 || path.split("/").some(part => part.length > 100)) return "Use up to 240 characters for the path and 100 for each part.";
  if (!safePath(path)) return "Use a relative path with letters, numbers, underscores, dots and dashes. Start each part with a letter, number or underscore.";
  const conflict = conflictingPath(paths, path);
  if (conflict) return `This path conflicts with ${conflict}. Choose another path.`;
  return null;
}

export async function supportingFiles(current: readonly SkillFile[], sources: readonly Source[]): Promise<SkillFile[]> {
  if (current.length + sources.length > MAX_SKILL_FILES) throw new Error(`A skill can have up to ${MAX_SKILL_FILES} files.`);
  const encoder = new TextEncoder();
  let bytes = current.reduce((sum, file) => sum + encoder.encode(file.text).length, 0);
  const paths = current.map(file => file.path);
  for (const file of sources) {
    const problem = filePathProblem(file.name, paths);
    if (problem) throw new Error(`${file.name}: ${problem}`);
    paths.push(file.name);
    bytes += file.size;
    if (bytes > MAX_SKILL_BYTES) throw new Error("Skill files cannot exceed 400,000 bytes in total.");
  }
  return Promise.all(sources.map(async file => decode(file.name, new Uint8Array(await file.arrayBuffer()))));
}

async function readArchive(file: Source, accept: (path: string, size: number) => boolean) {
  if (file.size > MAX_ARCHIVE_BYTES) throw new Error("Choose a ZIP under 2 MB or import the extracted folder.");
  const { unzipSync } = await import("fflate");
  const data = new Uint8Array(await file.arrayBuffer());
  try {
    const entries = unzipSync(data, {
      filter: ({ name, size, compression, originalSize }) => accept(name, compression === 0 ? size : originalSize),
    });
    return Object.entries(entries).map(([path, bytes]) => decode(path, bytes));
  } catch (error) {
    if (error instanceof Error && "code" in error) throw new Error("Could not open this ZIP. Try importing the extracted folder.");
    throw error;
  }
}

export async function importSkill(sources: readonly Source[]): Promise<{ key: string; files: SkillFile[] }> {
  const names = new Set<string>();
  let bytes = 0;
  function accept(path: string, size: number) {
    if (!include(path)) return false;
    if (path.includes("\\") || path.split("/").some((part) => !part || part === "." || part === "..")) throw new Error(`Invalid file path: ${path}`);
    if (names.has(path.toLowerCase())) throw new Error(`Duplicate file: ${path}`);
    names.add(path.toLowerCase());
    if (names.size > MAX_SKILL_FILES) throw new Error("Choose a skill with at most 40 files.");
    bytes += size;
    if (bytes > MAX_SKILL_BYTES) throw new Error("Skill files cannot exceed 400,000 bytes in total.");
    return true;
  }

  const first = sources[0];
  let files: SkillFile[];
  let fallback = "";
  if (sources.length === 1 && !first?.webkitRelativePath && /\.(zip|skill)$/i.test(first.name)) {
    files = await readArchive(first, accept);
    fallback = first.name.replace(/\.(zip|skill)$/i, "");
  } else {
    const selected = sources.filter((file) => accept(file.webkitRelativePath || file.name, file.size));
    files = await Promise.all(selected.map(async (file) => decode(file.webkitRelativePath || file.name, new Uint8Array(await file.arrayBuffer()))));
    if (files.length === 1 && !first?.webkitRelativePath && /\.md$/i.test(files[0].path)) {
      fallback = files[0].path.replace(/\.md$/i, "");
      files[0].path = "SKILL.md";
    }
  }

  const manifests = files.filter((file) => /(^|\/)skill\.md$/i.test(file.path));
  if (manifests.length !== 1) throw new Error("Choose one skill with a single SKILL.md file.");
  const manifest = manifests[0];
  const root = manifest.path.slice(0, manifest.path.lastIndexOf("/") + 1);
  if (root.split("/").length > 2 || files.some((file) => !file.path.startsWith(root))) {
    throw new Error("Place SKILL.md at the top of the skill folder with all supporting files inside it.");
  }
  const paths: string[] = [];
  for (const file of files) {
    file.path = file === manifest ? "SKILL.md" : file.path.slice(root.length);
    if (!safePath(file.path)) throw new Error(`Unsupported file path: ${file.path}`);
    if (conflictingPath(paths, file.path)) throw new Error(`Conflicting file path: ${file.path}`);
    paths.push(file.path);
  }

  const name = frontmatter(manifest.text)?.match(/^name:[ \t]*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
  const key = (name || root.slice(0, -1) || (fallback.toLowerCase() === "skill" ? "" : fallback)).toLowerCase();
  return { key, files: [manifest, ...files.filter((file) => file !== manifest).sort((a, b) => a.path.localeCompare(b.path))] };
}
