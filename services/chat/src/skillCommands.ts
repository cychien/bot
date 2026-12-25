import type { ComposerOffers } from "./abilities";

export function inlineSkills(offers: ComposerOffers): Set<string> {
  const names = new Set(offers.skills.map(skill => skill.name));
  for (const [name, description] of Object.entries(offers.skillDescriptions ?? {})) {
    if (description === null) names.delete(name);
    else names.add(name);
  }
  return names;
}

/** The skills whose call hands the work over to the bot, unless the owner has one of their own by that name. */
export function unattendedSkills(offers: ComposerOffers): Set<string> {
  return new Set(offers.skills.filter(({ name, unattended }) => unattended && !(name in (offers.skillDescriptions ?? {}))).map(({ name }) => name));
}

export function* commandTokens(text: string) {
  let code = "";
  for (const match of text.matchAll(/(`+|~{3,})|(?<=^|[\s，。！？、；：])\/([\p{L}\p{M}\p{N}:._-]*)(?=$|[\s，。！？、；：])/gu)) {
    if (match[1]) {
      if (!code) code = match[1];
      else if (match[1] === code) code = "";
    } else if (!code) {
      yield { name: match[2]!, start: match.index, end: match.index + match[0].length };
    }
  }
}

function without(text: string, start: number, end: number): string {
  const before = text.slice(0, start);
  const after = text.slice(end);
  return (before.endsWith(" ") && after.startsWith(" ") ? before + after.slice(1) : before + after).trim();
}

const call = (name: string, input: string) => (input ? `/${name} ${input}` : `/${name}`);

/** Whether a message hands its work over (`/auto`) or takes that back (`/auto off`), and what else it says. */
export function handover(text: string, names: ReadonlySet<string>): { name: string; on: boolean; rest: string } | null {
  for (const { name, start, end } of commandTokens(text)) {
    if (!names.has(name)) continue;
    const off = /^[ \t]+off(?![\p{L}\p{M}\p{N}_-])/iu.exec(text.slice(end))?.[0] ?? "";
    return { name, on: !off, rest: without(text, start, end + off.length) };
  }
  return null;
}

/** Box expands a leading skill. Keep the owner's original wording in the transcript. */
export function skillInput(text: string, names: ReadonlySet<string>): string {
  for (const { name, start, end } of commandTokens(text)) if (names.has(name)) return call(name, without(text, start, end));
  return text;
}

/** A message as the box takes it: who finishes the work first, then the skill it calls. */
export function boxInput(text: string, offers: ComposerOffers): string {
  const over = handover(text, unattendedSkills(offers));
  const rest = over ? over.rest : text;
  const input = /^[/$]\S+(?:\s|$)/.test(rest) ? rest : skillInput(rest, inlineSkills(offers));
  return over ? call(over.name, over.on ? input : `off ${input}`.trim()) : input;
}
