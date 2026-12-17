// An ability: a package installed on one bot (spec/ability.md). It is data, not code: installing one is a setting of
// kind `ability`, versioned and undone like any other, and the bot's bundle expands it, so uninstalling removes exactly
// what installing added.
//
// The catalog is this repository: `abilities/<id>/ability.json`, built into the Worker, each checked as it loads.
import { type AbilityManifest, type SkillEntry, checkManifest, configValues, holds, skillName } from "./abilityFormat.ts";
import { PACKAGES } from "./catalog.ts";

export type { AbilityManifest } from "./abilityFormat.ts";
export { abilityTitle } from "./catalog.ts";

/** What the box needs to put an installed ability on the machine, and to take it off again. */
export interface AbilityInstall {
  id: string;
  version: string;
  /** The package's folder in the box's checkout, where its commands run. */
  package: string;
  /** In order; a later entry overrides how an earlier bundle's skill is invoked. */
  skills: SkillEntry[];
  /** The setup steps that only prepare the machine (`command`, `auto`, not per target): run on install, undone on
   * removal. */
  machine: { id: string; run: string[]; undo: string[] | null }[];
}

/** An action as a device draws it: its condition already decided on this bot. */
export interface ActionView {
  id: string;
  label: string;
  where: ("composer" | "menu")[];
  do: { send: string } | { compose: string } | { skill: string; input?: string } | { open: string };
}

/** A manual skill as the composer offers it. */
export interface ManualSkill {
  name: string;
  label: string;
  hint: string;
  ask: string | null;
}

export interface AbilityView {
  id: string;
  name: string;
  summary: string;
  /** The version on this bot, or null when it is only offered. */
  installed: string | null;
  latest: string;
  /** What to add before it can install, or null. */
  blocked: string | null;
  actions: ActionView[];
  skills: ManualSkill[];
}

function built(): ReadonlyMap<string, AbilityManifest> {
  const found = new Map<string, AbilityManifest>();
  for (const { manifest, views } of PACKAGES) {
    const problems = checkManifest(manifest, views);
    if (problems.length) throw new Error(`An ability in the catalog is invalid: ${problems.join(" ")}`);
    const m = manifest as AbilityManifest;
    found.set(m.id, m);
  }
  return found;
}

const CATALOG = built();

export function catalog(): ReadonlyMap<string, AbilityManifest> {
  return CATALOG;
}

export function installOf(m: AbilityManifest): AbilityInstall {
  const commands = m.commands ?? {};
  const machine = m.setup.flatMap((step) =>
    step.kind === "command" && step.auto && step.per === undefined && step.when === undefined
      ? [{ id: step.id, run: commands[step.command]!.run, undo: step.undo ? commands[step.undo]!.run : null }]
      : [],
  );
  return { id: m.id, version: m.version, package: `abilities/${m.id}`, skills: m.skills, machine };
}

/** Whether an installed ability turns a Bucky feature on for its bot. */
export const hostFeature = (m: AbilityManifest, feature: "land") => (m.requires.host ?? []).includes(feature);

const PROVIDER_NAMES: Record<string, string> = { slack: "Slack", github: "GitHub", google: "Google" };

/** Why the bot cannot take the ability yet, naming each connector it lacks, or null. */
export function missingConnectors(manifest: AbilityManifest, providers: readonly string[]): string | null {
  const missing = (manifest.requires.connectors ?? []).filter((c) => !providers.includes(c.id));
  return missing.length ? `${manifest.name} needs ${missing.map((c) => PROVIDER_NAMES[c.id]).join(" and ")}. Add it to this bot first.` : null;
}

/** The manual skills an ability names with a label. A bundle's skills are known only on the machine, which offers
 * them in the composer's / menu with every other skill it holds. */
const manualSkills = (m: AbilityManifest): ManualSkill[] =>
  m.skills
    .filter((s) => s.invoke === "manual" && s.label !== undefined)
    .map((s) => ({ name: skillName(s.use), label: s.label!, hint: s.hint ?? "", ask: s.ask ?? null }));

/** The actions whose condition holds on the bot's config, in the shapes a device can carry out. */
function actionViews(m: AbilityManifest): ActionView[] {
  const state = { config: configValues(m) };
  return (m.actions ?? []).flatMap((a) =>
    holds(a.when, state) && ("send" in a.do || "compose" in a.do || "skill" in a.do || "open" in a.do) ? [{ id: a.id, label: a.label, where: a.where, do: a.do as ActionView["do"] }] : [],
  );
}

export function abilityViews(installed: ReadonlyMap<string, string>, providers: readonly string[]): AbilityView[] {
  return [...CATALOG.values()].map((m) => ({
    id: m.id,
    name: m.name,
    summary: m.summary,
    installed: installed.get(m.id) ?? null,
    latest: m.version,
    blocked: installed.has(m.id) ? null : missingConnectors(m, providers),
    actions: actionViews(m),
    skills: manualSkills(m),
  }));
}
