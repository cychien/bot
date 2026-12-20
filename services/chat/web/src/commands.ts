import type { ComposerOffers } from "../../src/abilities";
import type { Command } from "../../src/clientwire";

export function composerCommands(reported: readonly Command[], offers: ComposerOffers): Command[] {
  const commands = new Map(reported.map(command => [command.name, command]));
  for (const { name, hint, label } of offers.skills) {
    if (!commands.get(name)?.description) commands.set(name, { name, description: hint || label });
  }
  for (const [name, description] of Object.entries(offers.skillDescriptions ?? {})) {
    if (description === null) commands.delete(name);
    else commands.set(name, { name, description });
  }
  return [...commands.values()];
}

/** The commands to offer while the message is only `/` and part of a name: names that start with what was typed,
 * then names that contain it, then, past one letter, descriptions that do. Null when the message is not a command. */
export function suggest(commands: readonly Command[], text: string): Command[] | null {
  const typed = /^\/(\S*)$/.exec(text);
  if (!typed) return null;
  const q = typed[1]!.toLowerCase();
  const byName = (a: Command, b: Command) => a.name.localeCompare(b.name);
  const starts = commands.filter((c) => c.name.toLowerCase().startsWith(q)).sort(byName);
  const within = commands.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q)).sort(byName);
  const described = q.length > 1 ? commands.filter((c) => !c.name.toLowerCase().includes(q) && c.description.toLowerCase().includes(q)).sort(byName) : [];
  return [...starts, ...within, ...described];
}

export function groupedSuggestions(commands: readonly Command[], text: string, globalSkills: readonly string[] = []) {
  const matches = suggest(commands, text);
  if (!matches?.length) return null;
  const shared = new Set(globalSkills);
  const global: Command[] = [];
  const bot: Command[] = [];
  for (const command of matches) (shared.has(command.name) ? global : bot).push(command);
  const options = [...global, ...bot];
  const preferred = text === "/" ? 0 : options.indexOf(matches[0]!);
  return { options, preferred };
}

/** The command a message starts with, for drawing it apart from the words after it. */
export function leadingCommand(text: string): { command: string; rest: string } | null {
  const m = /^(\/[A-Za-z0-9][A-Za-z0-9:._-]*)(\s[\s\S]*)?$/.exec(text);
  return m ? { command: m[1]!, rest: m[2] ?? "" } : null;
}
