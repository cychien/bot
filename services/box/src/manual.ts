// Sibling links preserve relative imports for both owner-only and deferred skills outside native discovery.
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { SkillFile } from "../../chat/src/config.ts";
import type { HarnessId } from "../../chat/src/wire.ts";
import type { UserBlock } from "./attachments.ts";
import { userInvocable } from "./commands.ts";
import { type BotHome, writeAtomic, writeSkill } from "./home.ts";

const LIST = ".manual.json";
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

function entries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function target(path: string): string | null {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : "";
  } catch {
    return null;
  }
}

export type ManualSkills = Record<string, string | readonly SkillFile[]>;

export function mirrorManual(home: BotHome, manual: Readonly<ManualSkills>, packaged: Readonly<Record<string, string>> = {}): void {
  const wanted = new Map<string, ManualSkills[string]>();
  for (const name of entries(home.skills)) if (NAME.test(name)) wanted.set(name, join(home.skills, name));
  for (const [name, source] of Object.entries(manual)) wanted.set(name, source);
  mkdirSync(home.manual, { recursive: true });
  for (const name of entries(home.manual)) {
    if (name === LIST) continue;
    const source = wanted.get(name);
    if (source === undefined || (typeof source === "string" && source !== target(join(home.manual, name)))) {
      rmSync(join(home.manual, name), { recursive: true, force: true });
    }
  }
  for (const [name, source] of wanted) {
    const dir = join(home.manual, name);
    if (typeof source !== "string") writeSkill(dir, source);
    else if (target(dir) === null) symlinkSync(source, dir, "dir");
  }
  const commands = Object.entries(packaged).filter(([name]) => !wanted.has(name)).map(([name, ability]) => ({ name, ability }));
  writeAtomic(join(home.manual, LIST), `${JSON.stringify([...Object.keys(manual).sort(), ...commands])}\n`);
}

function manualRoot(home: BotHome, name: string): string | null {
  try {
    const list = JSON.parse(readFileSync(join(home.manual, LIST), "utf8")) as unknown;
    if (!Array.isArray(list)) return null;
    if (list.includes(name)) return home.manual;
    const ability = list.find(entry => entry?.name === name)?.ability;
    return typeof ability === "string" && NAME.test(ability) ? join(home.root, "abilities", ability, "package", "skills") : null;
  } catch {
    return null;
  }
}

/** `text` with the skill it starts with put in words, and the one that its input starts with in turn. */
function expand(text: string, home: BotHome, harness: HarnessId): string {
  const match = /^[/$]([a-z0-9][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return text;
  const name = match[1]!;
  const input = match[2] && expand(match[2].trim(), home, harness);
  const root = manualRoot(home, name);
  if (root && userInvocable(root, name)) return `Follow the skill in ${join(root, name, "SKILL.md")}${input ? ` for this: ${input}` : "."}`;
  if (harness === "codex" && userInvocable(home.skills, name)) return input ? `$${name} ${input}` : `$${name}`;
  return text;
}

export function withSkillCommand(content: string | UserBlock[], home: BotHome, harness: HarnessId): string | UserBlock[] {
  if (typeof content === "string") return expand(content, home, harness);
  const [first, ...rest] = content;
  return first?.type === "text" ? [{ type: "text", text: expand(first.text, home, harness) }, ...rest] : content;
}
