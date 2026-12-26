import { BUILT_IN, type AbilityManifest, type View } from "./abilityFormat.ts";
import bucky from "../../../abilities/bucky/ability.json" with { type: "json" };
import coding from "../../../abilities/coding/ability.json" with { type: "json" };
import { plainLine } from "./plainLine.ts";

/** Each package's manifest, and its views kept in files, by path. */
export const PACKAGES: readonly { manifest: unknown; views: Record<string, unknown> }[] = [
  { manifest: bucky, views: {} },
  { manifest: coding, views: {} },
];

const manifests = new Map<string, AbilityManifest>();
const viewsByAbility = new Map<string, Record<string, unknown>>();
for (const pkg of PACKAGES) {
  const manifest = pkg.manifest as AbilityManifest;
  if (manifests.has(manifest.id)) throw new Error("Duplicate ability id " + manifest.id);
  manifests.set(manifest.id, manifest);
  viewsByAbility.set(manifest.id, pkg.views);
}
if (!manifests.has(BUILT_IN)) throw new Error("Missing built-in ability");

export function catalog(): ReadonlyMap<string, AbilityManifest> {
  return manifests;
}

export function cardView(ability: string, name: string): { title: string; view: View } | undefined {
  const card = manifests.get(ability)?.cards?.[name];
  if (!card) return;
  const view = typeof card.view === "string" ? viewsByAbility.get(ability)?.[card.view] as View | undefined : card.view;
  if (view) return { title: card.title, view };
}

/** How a change to an ability reads: "the Coding ability". */
export const abilityTitle = (id: string) => `the ${manifests.get(id)?.name ?? id} ability`;

/** What a card is called where there is no room to draw it: its own title or question, else its kind's name. */
export function cardLine(card: { ability: string; card: string; data: Record<string, unknown> }): string {
  const own = card.data.title ?? card.data.question;
  if (typeof own === "string" && own) return plainLine(own.split("\n")[0]!);
  const manifest = manifests.get(card.ability);
  return manifest?.cards?.[card.card]?.title ?? "";
}
