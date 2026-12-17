// The abilities Bucky offers, as their packages hold them (abilities/<id>/), before any check. abilities.ts checks
// them; the web client reads only their names from here, so no checker ships to the browser.
import bucky from "../../../abilities/bucky/ability.json" with { type: "json" };
import coding from "../../../abilities/coding/ability.json" with { type: "json" };

/** Each package's manifest, and its views kept in files, by path. */
export const PACKAGES: readonly { manifest: unknown; views: Record<string, unknown> }[] = [
  { manifest: bucky, views: {} },
  { manifest: coding, views: {} },
];

const NAMES = new Map(PACKAGES.map(({ manifest }) => [(manifest as { id: string }).id, (manifest as { name: string }).name]));

/** How a change to an ability reads: "the Coding ability". */
export const abilityTitle = (id: string) => `the ${NAMES.get(id) ?? id} ability`;

/** What a card is called where there is no room to draw it: its own title or question, else its kind's name. */
export function cardLine(card: { ability: string; card: string; data: Record<string, unknown> }): string {
  const own = card.data.title ?? card.data.question;
  if (typeof own === "string" && own) return own.split("\n")[0]!;
  const manifest = PACKAGES.find(({ manifest }) => (manifest as { id: string }).id === card.ability)?.manifest as { cards?: Record<string, { title: string }> } | undefined;
  return manifest?.cards?.[card.card]?.title ?? "";
}
