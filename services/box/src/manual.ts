// ~/.agents/manual: the skills only the owner starts (spec/ability.md, Skills). No harness looks here, so no agent
// picks one on its own. Beside them is a link to every other skill in ~/.agents/skills, so a manual skill's
// `../<sibling>/` paths resolve exactly as they would among the others. The owner starts one by typing `/<name>`,
// which the box turns into an instruction any harness can follow.
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UserBlock } from "./attachments.ts";
import type { BotHome } from "./home.ts";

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

/** Brings ~/.agents/manual to `manual` (name to folder), with a link to each other skill beside them. */
export function mirrorManual(home: BotHome, manual: Readonly<Record<string, string>>): void {
  const wanted = new Map<string, string>();
  for (const name of entries(home.skills)) if (NAME.test(name)) wanted.set(name, join(home.skills, name));
  for (const [name, dir] of Object.entries(manual)) wanted.set(name, dir);
  mkdirSync(home.manual, { recursive: true });
  for (const name of entries(home.manual)) {
    if (name === LIST) continue;
    if (wanted.get(name) !== target(join(home.manual, name))) rmSync(join(home.manual, name), { recursive: true, force: true });
  }
  for (const [name, dir] of wanted) if (target(join(home.manual, name)) === null) symlinkSync(dir, join(home.manual, name), "dir");
  writeFileSync(join(home.manual, LIST), `${JSON.stringify(Object.keys(manual).sort())}\n`);
}

function manualNames(home: BotHome): string[] {
  try {
    const list = JSON.parse(readFileSync(join(home.manual, LIST), "utf8")) as unknown;
    return Array.isArray(list) ? list.filter((n): n is string => typeof n === "string") : [];
  } catch {
    return [];
  }
}

/** `/<name> <input>` for a manual skill, as an instruction every harness follows; anything else as it was. */
export function withManualSkill(content: string | UserBlock[], home: BotHome): string | UserBlock[] {
  const text = typeof content === "string" ? content : content[0]?.type === "text" ? content[0].text : null;
  const match = text === null ? null : /^\/([a-z0-9][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match || !manualNames(home).includes(match[1]!)) return content;
  const input = match[2]?.trim();
  const expanded = `Follow the skill in ${join(home.manual, match[1]!, "SKILL.md")}${input ? ` for this: ${input}` : "."}`;
  return typeof content === "string" ? expanded : [{ type: "text", text: expanded }, ...content.slice(1)];
}
