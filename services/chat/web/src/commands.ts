import type { ComposerOffers } from "../../src/abilities";
import type { Command } from "../../src/clientwire";
import { commandTokens } from "../../src/skillCommands";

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

export function commandHighlights(text: string, skills: ReadonlySet<string>, available?: readonly ComposerCommand[]) {
  return [...commandTokens(text)].filter(({ name, start }) => {
    if (!name) return false;
    if (start > 0) return skills.has(name);
    return !available || available.some(command => command.name === name);
  });
}

function commandAt(text: string, caret: number) {
  for (const token of commandTokens(text)) {
    if (token.start < caret && caret <= token.end) {
      return { ...token, query: text.slice(token.start + 1, caret) };
    }
  }
  return null;
}

function matchesFor(commands: readonly ComposerCommand[], query: string): ComposerCommand[] {
  const q = query.toLowerCase();
  const byName = (a: Command, b: Command) => a.name.localeCompare(b.name);
  const starts = commands.filter((c) => c.name.toLowerCase().startsWith(q)).sort(byName);
  const within = commands.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q)).sort(byName);
  const described = q.length > 1 ? commands.filter(c =>
    !c.name.toLowerCase().includes(q) && (c.description.toLowerCase().includes(q) || c.group?.toLowerCase().includes(q)),
  ).sort(byName) : [];
  return [...starts, ...within, ...described];
}

export function suggest(commands: readonly ComposerCommand[], text: string): ComposerCommand[] | null {
  const token = commandAt(text, text.length);
  return token ? matchesFor(commands, token.query) : null;
}

export function groupedSuggestions(commands: readonly ComposerCommand[], text: string, globalSkills: readonly string[] = [], caret = text.length, inline?: ReadonlySet<string>) {
  const token = commandAt(text, caret);
  if (!token) return null;
  const available = token.start && inline ? commands.filter(c => inline.has(c.name)) : commands;
  const matches = matchesFor(available, token.query);
  if (!matches.length) return null;
  const shared = new Set(globalSkills);
  const rank = (command: ComposerCommand) => shared.has(command.name) ? 0 : command.group ? 2 : 1;
  const options = [...matches].sort((a, b) => rank(a) - rank(b) || (a.group ?? "").localeCompare(b.group ?? ""));
  const preferred = token.query === "" ? 0 : options.indexOf(matches[0]!);
  return { options, preferred, token };
}
