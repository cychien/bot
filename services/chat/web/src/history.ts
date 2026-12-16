import { abilityTitle } from "../../src/abilities";
import type { Item, Version } from "../../src/config";

export const LABEL: Record<Item["kind"], string> = { profile: "Profile", soul: "Soul", instructions: "Instructions", skill: "Skill", automation: "Routine", ability: "Ability" };

/** The newest version of each setting: the only ones the Desk lets Undo. */
export function latestVersions(history: Version[]): Set<number> {
  const seen = new Set<string>();
  const latest = new Set<number>();
  for (const v of [...history].sort((a, b) => b.id - a.id)) {
    const key = `${v.kind}:${v.key}`;
    if (seen.has(key)) continue;
    seen.add(key);
    latest.add(v.id);
  }
  return latest;
}

export function describe(v: Version): string {
  const what =
    v.kind === "skill" ? `skill ${v.key}` : v.kind === "ability" ? abilityTitle(v.key) : v.kind === "automation" ? `${v.rule ? "rule" : "routine"} ${v.key}` : LABEL[v.kind].toLowerCase();
  if (v.undoes !== null) return `Undid a change to ${what}`;
  return v.removed ? `Removed ${what}` : v.added ? `Added ${what}` : `Changed ${what}`;
}
