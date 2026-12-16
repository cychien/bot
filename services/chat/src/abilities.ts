// An ability: skills, instructions, required connectors, machine setup, and actions, packaged and installed on a bot
// from a catalog. It is data, not code: installing one is a setting of kind `ability`, versioned and undone like any
// other, and the bot's bundle expands it, so uninstalling removes exactly what installing added.
//
// The catalog is this repository: `abilities/<id>/ability.json`, built into the Worker. Coding is the first.
import coding from "../../../abilities/coding/ability.json" with { type: "json" };

const CONNECTOR_IDS = ["slack", "github", "google"] as const;
type ConnectorId = (typeof CONNECTOR_IDS)[number];
const FEATURES = ["land"] as const;
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

export interface AbilityAction {
  id: string;
  label: string;
  /** Put in the composer for the owner to send. */
  prompt: string;
}

export interface AbilityUi {
  actions: AbilityAction[];
}

export interface AbilityManifest {
  id: string;
  name: string;
  summary: string;
  /** Changes whenever what it installs changes. */
  version: string;
  /** skit targets of this repository's library (a bundle, such as `eng`, or one skill), installed on the machine with
   * skit, which always adds the shared bundle and registers the hooks its skills bring. */
  skills: string[];
  /** Added to the bot's instructions while installed. */
  instructions: string;
  /** The bot must have each before the ability installs. */
  connectors: ConnectorId[];
  /** Commands (argv, no shell) the box runs from its repository checkout: `install` after the skills, `remove` before
   * they go. Each must be safe to run again. */
  setup: { id: string; install: string[]; remove: string[] }[];
  /** `land`: the bot takes land work for its repositories. */
  features: (typeof FEATURES)[number][];
  ui: AbilityUi;
}

/** What the box needs to put an installed ability on the machine, and to take it off again. */
export type AbilityInstall = Pick<AbilityManifest, "id" | "version" | "skills" | "setup">;

export interface AbilityView {
  id: string;
  name: string;
  summary: string;
  /** The version on this bot, or null when it is only offered. */
  installed: string | null;
  latest: string;
  /** What to add before it can install, or null. */
  blocked: string | null;
  ui: AbilityUi;
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= max;
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string" && s.length > 0 && s.length <= 400);

/** A manifest, or every reason it is not one. Every manifest in the catalog passes it in CI. */
export function parseManifest(value: unknown): AbilityManifest | string[] {
  if (!object(value)) return ["The manifest is not an object."];
  const problems: string[] = [];
  const v = value;
  if (typeof v.id !== "string" || !ID.test(v.id)) problems.push("id: up to 40 lowercase letters, numbers, and dashes.");
  if (!text(v.name, 40)) problems.push("name: up to 40 characters.");
  if (!text(v.summary, 200)) problems.push("summary: up to 200 characters.");
  if (!text(v.version, 40)) problems.push("version: up to 40 characters.");
  if (!strings(v.skills) || !v.skills.length || !v.skills.every((s) => ID.test(s))) problems.push("skills: skit targets, such as eng or quick-feature.");
  if (typeof v.instructions !== "string" || v.instructions.length > 16_000) problems.push("instructions: up to 16,000 characters.");
  if (!Array.isArray(v.connectors) || !v.connectors.every((c) => (CONNECTOR_IDS as readonly unknown[]).includes(c))) problems.push(`connectors: any of ${CONNECTOR_IDS.join(", ")}.`);
  if (!Array.isArray(v.setup) || !v.setup.every((s) => object(s) && typeof s.id === "string" && ID.test(s.id) && strings(s.install) && strings(s.remove))) {
    problems.push("setup: steps of {id, install, remove}, each command a list of words.");
  }
  if (!Array.isArray(v.features) || !v.features.every((f) => (FEATURES as readonly unknown[]).includes(f))) problems.push(`features: any of ${FEATURES.join(", ")}.`);
  const ui = object(v.ui) ? v.ui : null;
  if (!ui || !Array.isArray(ui.actions) || !ui.actions.every((a) => object(a) && typeof a.id === "string" && ID.test(a.id) && text(a.label, 40) && text(a.prompt, 4000) && Object.keys(a).length === 3)) {
    problems.push("ui: actions of {id, label, prompt}.");
  }
  const unknown = Object.keys(v).filter((k) => !KEYS.includes(k));
  if (unknown.length) problems.push(`Unknown fields: ${unknown.join(", ")}.`);
  if (problems.length) return problems;
  const m = v as unknown as AbilityManifest;
  return { id: m.id, name: m.name, summary: m.summary, version: m.version, skills: m.skills, instructions: m.instructions, connectors: m.connectors, setup: m.setup, features: m.features, ui: { actions: m.ui.actions } };
}

const KEYS = ["id", "name", "summary", "version", "skills", "instructions", "connectors", "setup", "features", "ui"];

function built(values: unknown[]): ReadonlyMap<string, AbilityManifest> {
  const found = new Map<string, AbilityManifest>();
  for (const value of values) {
    const manifest = parseManifest(value);
    if (Array.isArray(manifest)) throw new Error(`An ability in the catalog is invalid: ${manifest.join(" ")}`);
    found.set(manifest.id, manifest);
  }
  return found;
}

const CATALOG = built([coding]);

export function catalog(): ReadonlyMap<string, AbilityManifest> {
  return CATALOG;
}

export const installOf = (m: AbilityManifest): AbilityInstall => ({ id: m.id, version: m.version, skills: m.skills, setup: m.setup });

/** How a change to an ability reads: "the Coding ability". */
export const abilityTitle = (id: string) => `the ${CATALOG.get(id)?.name ?? id} ability`;

const PROVIDER_NAMES: Record<ConnectorId, string> = { slack: "Slack", github: "GitHub", google: "Google" };

/** Why the bot cannot take the ability yet, naming each connector it lacks, or null. */
export function missingConnectors(manifest: AbilityManifest, providers: readonly string[]): string | null {
  const missing = manifest.connectors.filter((c) => !providers.includes(c));
  return missing.length ? `${manifest.name} needs ${missing.map((c) => PROVIDER_NAMES[c]).join(" and ")}. Add it to this bot first.` : null;
}

export function abilityViews(installed: ReadonlyMap<string, string>, providers: readonly string[]): AbilityView[] {
  return [...CATALOG.values()].map((m) => ({
    id: m.id,
    name: m.name,
    summary: m.summary,
    installed: installed.get(m.id) ?? null,
    latest: m.version,
    blocked: installed.has(m.id) ? null : missingConnectors(m, providers),
    ui: m.ui,
  }));
}
