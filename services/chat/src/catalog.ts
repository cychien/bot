// The abilities Bucky offers, as their packages hold them (abilities/<id>/), before any check. abilities.ts checks
// them; the web client reads only their names from here, so no checker ships to the browser.
import coding from "../../../abilities/coding/ability.json" with { type: "json" };

/** Each package's manifest, and its views kept in files, by path. */
export const PACKAGES: readonly { manifest: unknown; views: Record<string, unknown> }[] = [{ manifest: coding, views: {} }];

const NAMES = new Map(PACKAGES.map(({ manifest }) => [(manifest as { id: string }).id, (manifest as { name: string }).name]));

/** How a change to an ability reads: "the Coding ability". */
export const abilityTitle = (id: string) => `the ${NAMES.get(id) ?? id} ability`;
