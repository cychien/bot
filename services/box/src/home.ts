// The bot's home (spec/home.md): one tree under ~/.agents that no harness owns. The box writes it from the Desk's
// bundle; each harness reads it through its adapter, so a conversation that moves between harnesses keeps the bot's
// soul, instructions, memory, and skills.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface BotHome {
  root: string;
  /** The account's, the bot's, and its abilities' instructions, then Bucky's rules. */
  agents: string;
  soul: string;
  memory: string;
  memoryIndex: string;
  /** Skills every harness may reach for on its own. */
  skills: string;
  /** Skills only the owner starts (manual.ts). */
  manual: string;
}

export function botHome(home: string): BotHome {
  const root = join(home, ".agents");
  const memory = join(root, "memory");
  return { root, agents: join(root, "AGENTS.md"), soul: join(root, "SOUL.md"), memory, memoryIndex: join(memory, "MEMORY.md"), skills: join(root, "skills"), manual: join(root, "manual") };
}

export const MEMORY_RULES = `## Memory

Your memory is the folder ~/.agents/memory, the same whichever harness you run on. It holds one fact per file, each with front matter naming it (name, description, and type: user, feedback, project, or reference), and MEMORY.md indexes them, one line per file: \`- [Title](file.md): what it is about\`. Save what will matter in a later conversation: who the owner is, how they want you to work, decisions on ongoing work, and where things are. Update the file that already covers a fact instead of adding another, delete one that turned out wrong, and never keep a secret there.`;

const EMPTY_INDEX = "# Memory\n";

export function ensureMemory(home: BotHome): void {
  mkdirSync(home.memory, { recursive: true });
  if (!existsSync(home.memoryIndex)) writeFileSync(home.memoryIndex, EMPTY_INDEX);
}

function read(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

/** What a session starts with: the soul first, then the instructions, and the memory index for a harness that does
 * not load it itself. */
export function sessionInstructions(home: BotHome, memory: boolean): string {
  const index = memory ? read(home.memoryIndex) : "";
  return [read(home.soul), read(home.agents), index && index !== EMPTY_INDEX.trim() ? `## What you remember\n\n${index}` : ""].filter(Boolean).join("\n\n");
}

/** Claude Code's adapter: its own memory kept in the shared store, and a repository's AGENTS.md read beside its
 * CLAUDE.md. */
export function claudeArgs(home: BotHome): string[] {
  const instructions = sessionInstructions(home, false);
  const settings = {
    autoMemoryDirectory: home.memory,
    pluginConfigs: { "cc-plugin-agents-md@builtin": { options: { instructionFiles: "claude-md-and-agents-md" } } },
  };
  return [...(instructions ? ["--append-system-prompt", instructions] : []), "--settings", JSON.stringify(settings)];
}

const toml = (value: string) => JSON.stringify(value);

/** Codex's adapter, as `-c` overrides: the same instructions with the memory index, its own memory off, and a
 * repository that has only a CLAUDE.md read as its AGENTS.md. */
export function codexOverrides(home: BotHome): string[] {
  const instructions = sessionInstructions(home, true);
  return [
    ...(instructions ? [`developer_instructions=${toml(instructions)}`] : []),
    "features.memories=false",
    `project_doc_fallback_filenames=${JSON.stringify(["CLAUDE.md"])}`,
  ];
}
