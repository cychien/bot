import type { Settings } from "../../src/config";

/** The skills its installed abilities bring a bot, each credited to the ability. */
export function abilityUses(info: Settings): { use: string; invoke: "manual" | "auto" | null; ability: string }[] {
  return (info.abilities ?? []).filter((a) => a.installed !== null).flatMap((a) => a.uses.map((u) => ({ ...u, ability: a.name })));
}
