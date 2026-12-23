import { abilityTitle } from "../../src/catalog";
import type { Item, Version } from "../../src/config";

export const LABEL: Record<Item["kind"], string> = { profile: "Profile", role: "Role", skill: "Skill", memory: "Memory", automation: "Routine", ability: "Ability" };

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

/** A version as words: what was done, and to what. */
export function change(v: Version): { verb: string; what: string } {
  const what = settingName(v);
  if (v.undoes !== null) return { verb: "undid a change to", what };
  if (v.toggle) return { verb: v.toggle.enabled ? "enabled" : "paused", what: v.toggle.name };
  if (v.ran) return { verb: "ran", what };
  return { verb: v.removed ? "removed" : v.added ? "added" : "changed", what };
}

function settingName(v: Version): string {
  if (v.kind === "skill") return `skill ${v.key}`;
  if (v.kind === "memory") return `memory “${v.memoryTitle ?? v.key}”`;
  if (v.kind === "ability") return abilityTitle(v.key);
  if (v.kind === "automation") {
    const name = v.automationTitle ? `“${v.automationTitle}”` : v.key;
    return `${v.rule ? "trigger" : "routine"} ${name}`;
  }
  return v.roleOnly ? "role" : LABEL[v.kind].toLowerCase();
}

export function describe(v: Version): string {
  const { verb, what } = change(v);
  return `${verb[0]!.toUpperCase()}${verb.slice(1)} ${what}`;
}

export function activitySummary(v: Version) {
  const kind = v.rule ? "Trigger" : v.roleOnly ? "Role" : LABEL[v.kind];
  const title = v.automationTitle ?? v.memoryTitle ?? v.toggle?.name ?? (v.kind === "ability" ? abilityTitle(v.key) : v.key || kind);
  if (v.ran) return { kind, title, detail: "ran once" };
  const action = v.undoes !== null ? "reverted" : v.fixed ? "updated" : v.removed ? "removed" : v.added ? "added" :
    v.toggle ? (v.toggle.enabled ? "enabled" : "paused") : "edited";
  return { kind, title, detail: `was ${action}` };
}
