// The slash commands the owner can type in the bot's chat, as Claude Code's init names them, with each skill's
// description from its SKILL.md. Sent to the Desk when they change and on every link open.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COMMAND_DESCRIPTION_LIMIT, type Command, cut } from "../../chat/src/wire.ts";

/** Claude Code's own commands worth offering in a chat, in its words. The rest (a heap dump, a terminal color, `/clear`,
 * which the chat's New conversation does) are left out, though typing one still runs it. */
const OWN: Record<string, string> = {
  compact: "Summarize the conversation so far to free up context",
  context: "Show what fills the context",
  usage: "Show this session's cost and usage",
  model: "Show or switch the model",
  effort: "Show or set the reasoning effort",
  init: "Write a CLAUDE.md that describes this repository",
  "security-review": "Review the pending changes for security issues",
  recap: "Recap this session",
};

function frontMatter(path: string): string | null {
  try {
    return /^---\n([\s\S]*?)\n---/.exec(readFileSync(path, "utf8"))?.[1] ?? "";
  } catch {
    return null;
  }
}

/** A skill's description, from the first SKILL.md of `dirs` that has one. */
export function skillDescription(name: string, dirs: readonly string[]): string {
  for (const dir of dirs) {
    const front = frontMatter(join(dir, name, "SKILL.md"));
    const line = front === null ? undefined : /^description:\s*(.*)$/m.exec(front)?.[1]?.trim();
    if (line) return cut(line.replace(/^(["'])(.*)\1$/, "$2"), COMMAND_DESCRIPTION_LIMIT);
  }
  return "";
}

/** The skills on disk in `dirs` that the owner may type: each folder with a SKILL.md, less those marked
 * `user-invocable: false`. */
export function installedSkills(dirs: readonly string[]): string[] {
  const names = new Set<string>();
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const front = frontMatter(join(dir, name, "SKILL.md"));
      if (front !== null && !/^user-invocable:\s*false\s*$/m.test(front)) names.add(name);
    }
  }
  return [...names];
}

/** The commands as the client offers them: the skills, described from `dirs`, and those of Claude Code's own `commands`
 * worth offering, sorted by name. */
export function describe(commands: readonly string[], skills: readonly string[], dirs: readonly string[]): Command[] {
  const skill = new Set(skills);
  const own = commands.filter((name) => !skill.has(name) && name in OWN);
  return [...new Set([...skill, ...own])]
    .map((name) => ({ name, description: skill.has(name) ? skillDescription(name, dirs) : OWN[name]! }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

type Reported = { commands: readonly string[]; skills: readonly string[] };

/** The last list, sent again on every link open and whenever it changes: when a process names its commands, or when the
 * skills on disk change, which a process started earlier does not see. What a process last named is kept in `saved`, so
 * a box that just started offers the list before any process runs. */
export class Commands {
  private list: Command[] | null = null;
  private reported: Reported | null;
  private readonly send: (commands: Command[]) => void;
  private readonly loaded: readonly string[];
  private readonly dirs: readonly string[];
  private readonly saved: string | null;

  /** `loaded`: the folders Claude Code loads skills from; `dirs`: those and any others to read descriptions from. */
  constructor(loaded: readonly string[], dirs: readonly string[], send: (commands: Command[]) => void, saved: string | null = null) {
    this.loaded = loaded;
    this.dirs = dirs;
    this.send = send;
    this.saved = saved;
    this.reported = saved === null ? null : readReported(saved);
  }

  report(commands: readonly string[], skills: readonly string[]): void {
    this.reported = { commands, skills: skills.filter((name) => commands.includes(name)) };
    if (this.saved !== null) writeFileSync(this.saved, JSON.stringify(this.reported) + "\n");
    this.rescan();
  }

  /** The skills on disk may have changed: offer what a process started now would load. */
  rescan(): void {
    if (this.reported === null) return;
    const skills = [...new Set([...this.reported.skills, ...installedSkills(this.loaded)])];
    const list = describe(this.reported.commands, skills, this.dirs);
    if (this.list !== null && JSON.stringify(list) === JSON.stringify(this.list)) return;
    this.list = list;
    this.send(list);
  }

  opened(): void {
    if (this.list !== null) this.send(this.list);
  }
}

function readReported(path: string): Reported | null {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<Reported>;
    const strings = (list: unknown) => Array.isArray(list) && list.every((item) => typeof item === "string");
    return strings(value.commands) && strings(value.skills) ? { commands: value.commands!, skills: value.skills! } : null;
  } catch {
    return null;
  }
}
