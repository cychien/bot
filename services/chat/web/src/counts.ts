import type { Settings } from "../../src/config";

/** The skills its installed abilities bring a bot, each credited to the ability. */
export function abilityUses(info: Settings): { use: string; invoke: "manual" | "auto" | null; ability: string }[] {
  return (info.abilities ?? []).filter((a) => a.installed !== null).flatMap((a) => a.uses.map((u) => ({ ...u, ability: a.name })));
}

/** How many things each section of a bot's info lists. */
export function sectionCounts(info: Settings) {
  return {
    automations: info.items.filter((i) => i.kind === "automation").length,
    connections: info.connections?.length ?? 0,
    skills: info.items.filter((i) => i.kind === "skill").length + abilityUses(info).length,
    memory: info.items.filter((i) => i.kind === "memory").length,
  };
}
