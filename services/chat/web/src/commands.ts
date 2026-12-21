import type { ComposerOffers } from "../../src/abilities";
import type { Command } from "../../src/clientwire";

export type ComposerCommand = Command & { group?: string };

const sentences = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "sentence" }) : null;

export function commandSummary(description: string): string {
  return sentences?.segment(description).containing(0)?.segment.trim() ?? description;
}

export function composerCommands(reported: readonly Command[], offers: ComposerOffers): ComposerCommand[] {
  const commands = new Map<string, ComposerCommand>(reported.map(command => [command.name, command]));
  for (const { name, hint, label, group } of offers.skills) {
    if (!commands.get(name)?.description) commands.set(name, { name, description: hint || label, group });
  }
  for (const [name, description] of Object.entries(offers.skillDescriptions ?? {})) {
    if (description === null) commands.delete(name);
    else commands.set(name, { name, description });
  }
  return [...commands.values()];
}

/** The commands to offer while the message is only `/` and part of a name: names that start with what was typed,
 * then names that contain it, then, past one letter, descriptions that do. Null when the message is not a command. */
export function suggest(commands: readonly ComposerCommand[], text: string): ComposerCommand[] | null {
  const typed = /^\/(\S*)$/.exec(text);
  if (!typed) return null;
  const q = typed[1]!.toLowerCase();
  const byName = (a: Command, b: Command) => a.name.localeCompare(b.name);
  const starts = commands.filter((c) => c.name.toLowerCase().startsWith(q)).sort(byName);
  const within = commands.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q)).sort(byName);
  const described = q.length > 1 ? commands.filter(c =>
    !c.name.toLowerCase().includes(q) && (c.description.toLowerCase().includes(q) || c.group?.toLowerCase().includes(q)),
  ).sort(byName) : [];
  return [...starts, ...within, ...described];
}

export function groupedSuggestions(commands: readonly ComposerCommand[], text: string, globalSkills: readonly string[] = []) {
  const matches = suggest(commands, text);
  if (!matches?.length) return null;
  const shared = new Set(globalSkills);
  const rank = (command: ComposerCommand) => shared.has(command.name) ? 0 : command.group ? 2 : 1;
  const options = [...matches].sort((a, b) => rank(a) - rank(b) || (a.group ?? "").localeCompare(b.group ?? ""));
  const preferred = text === "/" ? 0 : options.indexOf(matches[0]!);
  return { options, preferred };
}

/** The command a message starts with, for drawing it apart from the words after it. */
export function leadingCommand(text: string): { command: string; rest: string } | null {
  const m = /^(\/[A-Za-z0-9][A-Za-z0-9:._-]*)(\s[\s\S]*)?$/.exec(text);
  return m ? { command: m[1]!, rest: m[2] ?? "" } : null;
}
