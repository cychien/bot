// The slash commands the owner can type in the bot's chat, as Claude Code's init names them, with each skill's
// description from its SKILL.md. Sent to the Desk when they change and on every link open.
import { readFileSync } from "node:fs";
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

/** A skill's description, from the first SKILL.md of `dirs` that has one. */
export function skillDescription(name: string, dirs: readonly string[]): string {
  for (const dir of dirs) {
    let text: string;
    try {
      text = readFileSync(join(dir, name, "SKILL.md"), "utf8");
    } catch {
      continue;
    }
    const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
    const line = /^description:\s*(.*)$/m.exec(front)?.[1]?.trim();
    if (line) return cut(line.replace(/^(["'])(.*)\1$/, "$2"), COMMAND_DESCRIPTION_LIMIT);
  }
  return "";
}

/** The commands as the client offers them: the skills, described from `dirs`, and Claude Code's own worth offering, sorted
 * by name. */
export function describe(commands: readonly string[], skills: readonly string[], dirs: readonly string[]): Command[] {
  const skill = new Set(skills);
  return [...new Set(commands)]
    .filter((name) => skill.has(name) || name in OWN)
    .map((name) => ({ name, description: skill.has(name) ? skillDescription(name, dirs) : OWN[name]! }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The last list, sent again on every link open and whenever a process says a different one. */
export class Commands {
  private list: Command[] | null = null;
  private readonly send: (commands: Command[]) => void;
  private readonly dirs: readonly string[];

  constructor(dirs: readonly string[], send: (commands: Command[]) => void) {
    this.dirs = dirs;
    this.send = send;
  }

  report(commands: readonly string[], skills: readonly string[]): void {
    const list = describe(commands, skills, this.dirs);
    if (this.list !== null && JSON.stringify(list) === JSON.stringify(this.list)) return;
    this.list = list;
    this.send(list);
  }

  opened(): void {
    if (this.list !== null) this.send(this.list);
  }
}
