import type { ComposerOffers } from "./abilities";

export function inlineSkills(offers: ComposerOffers): Set<string> {
  const names = new Set(offers.skills.map(skill => skill.name));
  for (const [name, description] of Object.entries(offers.skillDescriptions ?? {})) {
    if (description === null) names.delete(name);
    else names.add(name);
  }
  return names;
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

/** Box expands a leading skill. Keep the owner's original wording in the transcript. */
export function skillInput(text: string, names: ReadonlySet<string>): string {
  for (const { name, start, end } of commandTokens(text)) {
    if (!names.has(name)) continue;
    const before = text.slice(0, start);
    const after = text.slice(end);
    const input = (before.endsWith(" ") && after.startsWith(" ") ? before + after.slice(1) : before + after).trim();
    return input ? `/${name} ${input}` : `/${name}`;
  }
  return text;
}
