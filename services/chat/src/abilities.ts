// An ability: a package installed on one bot (spec/ability.md). It is data, not code: installing one is a setting of
// kind `ability`, versioned and undone like any other, and the bot's bundle expands it, so uninstalling removes exactly
// what installing added.
//
// The catalog is this repository: `abilities/<id>/ability.json`, built into the Worker, which checks every package as
// it loads (abilityCheck.ts).
import { type AbilityManifest, BUILT_IN, type ConfigValue, type Field, type SkillEntry, type Step, configValues, holds, skillName } from "./abilityFormat.ts";
import { catalog } from "./catalog.ts";
import type { SetupReport, StepState } from "./wire.ts";

export type { AbilityManifest } from "./abilityFormat.ts";
export { abilityTitle, catalog } from "./catalog.ts";
export type { SetupReport, SetupRow, StepState } from "./wire.ts";

/** A command as the box runs it: its argv, with `{name}` words for its parameters. */
export interface BoxCommand {
  run: string[];
  params: string[];
  timeoutS: number;
}

/** A setup step the machine judges and runs (spec/ability.md, Setup): every kind but `connect` and `form`, which the
 * Desk judges itself. `active` is its `when`, already decided on the bot's config. */
export interface BoxStep {
  id: string;
  kind: "command" | "agent" | "external";
  per: string | null;
  optional: boolean;
  auto: boolean;
  active: boolean;
  command: BoxCommand | null;
  undo: BoxCommand | null;
  check: BoxCommand | null;
  /** What an agent step asks the bot: its prompt, or its skill, which gets the target as its input. */
  prompt: string | null;
  skill: string | null;
}

/** What the box needs to put an installed ability on the machine, set it up, and take it off again. */
export interface AbilityInstall {
  id: string;
  version: string;
  /** The package's folder in the box's checkout, where its commands run. */
  package: string;
  config?: Record<string, ConfigValue>;
  /** In order; a later entry overrides how an earlier bundle's skill is invoked. */
  skills: SkillEntry[];
  /** The setup steps that only prepare the machine (`command`, `auto`, not per target): run on install, undone on
   * removal. */
  machine: { id: string; run: string[]; undo: string[] | null }[];
  /** Every setup step the machine judges, in order, among the Desk's own (each named, for order). */
  steps: (BoxStep | { id: string; kind: "connect" | "form" })[];
  /** How to find each kind of target. */
  targets: Record<string, BoxCommand>;
}

/** A config field as the settings form draws it. */
export interface FieldView {
  key: string;
  type: Field["type"];
  title: string;
  description: string;
  required: boolean;
  options: { value: string | number | boolean; label: string; description: string }[];
  min: number | null;
  max: number | null;
  placeholder: string;
}

/** A step has one row per target, or one row for the bot. */
export interface StepView {
  id: string;
  kind: Step["kind"];
  title: string;
  why: string;
  optional: boolean;
  per: string | null;
  connector: string | null;
  fields: string[];
  body: string | null;
  link: string | null;
  rows: { target: string | null; label: string | null; state: StepState; detail: string | null }[];
}

export interface SetupView {
  /** Every step without a target is done or skipped. */
  ready: boolean;
  steps: StepView[];
  /** Each kind of target, with what the machine last found. */
  targets: { kind: string; title: string; found: { id: string; label: string }[] }[];
  /** When the machine last reported, or null when it never has. */
  checkedAt: number | null;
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
  group: string;
  label: string;
  hint: string;
  ask: string | null;
  unattended?: true;
}

export interface ComposerOffers {
  active: string[];
  actions: ActionView[];
  skills: ManualSkill[];
  /** Settings override the box's last report. Null hides a skill until the box catches up. */
  skillDescriptions?: Record<string, string | null>;
  globalSkills?: string[];
}

export interface AbilityView {
  id: string;
  name: string;
  summary: string;
  /** The version on this bot, or null when it is only offered. */
  installed: string | null;
  latest: string;
  /** What the ability needs, for its tile: each connector with why. */
  needs: { connector: string; why: string }[];
  actions: ActionView[];
  skills: ManualSkill[];
  /** What it puts in the bot's skills, as bot info credits them to it: a skill or a whole bundle, and who starts it. */
  uses: { use: string; invoke: "manual" | "auto" | null }[];
  /** Available once installed. */
  config: { fields: FieldView[]; values: Record<string, ConfigValue> } | null;
  setup: SetupView | null;
}

const DEFAULT_TIMEOUT_S = 120;

function boxCommand(m: AbilityManifest, id: string | undefined): BoxCommand | null {
  const c = id === undefined ? undefined : m.commands?.[id];
  return c ? { run: c.run, params: Object.keys(c.params ?? {}), timeoutS: c.timeout_s ?? DEFAULT_TIMEOUT_S } : null;
}

/** `unattended`: whether the bot's box knows a turn that goes on without the owner. Only such a box has these skills. */
const skillsFor = (m: AbilityManifest, unattended: boolean) => m.skills.filter((s) => unattended || !s.unattended);

/** `config` is what the owner set on this bot; each step's `when` is decided on it here. */
export function installOf(m: AbilityManifest, config: Readonly<Record<string, ConfigValue>> = {}, unattended = true): AbilityInstall {
  const commands = m.commands ?? {};
  const state = { config: configValues(m, config) };
  const machine = m.setup.flatMap((step) =>
    step.kind === "command" && step.auto && step.per === undefined && step.when === undefined
      ? [{ id: step.id, run: commands[step.command]!.run, undo: step.undo ? commands[step.undo]!.run : null }]
      : [],
  );
  const steps = m.setup.map((step): AbilityInstall["steps"][number] => {
    if (step.kind === "connect" || step.kind === "form") return { id: step.id, kind: step.kind };
    return {
      id: step.id,
      kind: step.kind,
      per: step.per ?? null,
      optional: step.optional === true,
      auto: step.auto === true,
      active: holds(step.when, state),
      command: step.kind === "command" ? boxCommand(m, step.command) : null,
      undo: step.kind === "command" ? boxCommand(m, step.undo) : null,
      check: step.kind === "command" ? null : boxCommand(m, step.check),
      prompt: step.kind === "agent" ? (step.prompt ?? null) : null,
      skill: step.kind === "agent" ? (step.skill ?? null) : null,
    };
  });
  const targets = Object.fromEntries(Object.entries(m.targets ?? {}).map(([name, t]) => [name, boxCommand(m, t.find)!]));
  return { id: m.id, version: m.version, package: `abilities/${m.id}`, config: state.config, skills: skillsFor(m, unattended), machine, steps, targets };
}

/** A config field's value, checked against its type, or why it cannot be one. */
function fieldValue(field: Field, value: unknown): unknown {
  if (value === null) return null;
  if (field.type === "text" || field.type === "longtext") {
    if (typeof value !== "string" || (field.max !== undefined && value.length > field.max)) return undefined;
    return field.pattern && !new RegExp(field.pattern).test(value) ? undefined : value;
  }
  if (field.type === "number") return typeof value === "number" && Number.isFinite(value) && (field.min ?? -Infinity) <= value && value <= (field.max ?? Infinity) ? value : undefined;
  if (field.type === "toggle") return typeof value === "boolean" ? value : undefined;
  const allowed = Array.isArray(field.options) ? field.options.map((o) => o.value) : null;
  if (field.type === "choice") return allowed === null || allowed.includes(value as string) ? value : undefined;
  if (field.type === "list") {
    if (!Array.isArray(value) || value.length > 200) return undefined;
    return value.every((v) => (allowed === null ? typeof v === "string" && v.length <= 400 : allowed.includes(v))) ? value : undefined;
  }
  return undefined;
}

/** The config an owner saves, checked against the ability's fields, or why it cannot be saved. */
export function parseConfig(m: AbilityManifest, value: unknown): Record<string, ConfigValue> | string {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return "The settings are not an object.";
  const fields = m.config ?? {};
  const config: Record<string, ConfigValue> = {};
  for (const [key, given] of Object.entries(value)) {
    const field = fields[key];
    if (!field) return `${m.name} has no setting named ${key}.`;
    if (field.type === "secret") return `${field.title ?? key} cannot be saved here yet.`;
    const checked = fieldValue(field, given);
    if (checked === undefined) return `${field.title ?? key} is not a valid value.`;
    config[key] = checked as ConfigValue;
  }
  return config;
}

const CARD_DATA_LIMIT = 32_000;

/** A card's data as the bot gave it, checked against the card's fields, or why it cannot be shown. */
export function cardData(fields: Readonly<Record<string, Field>>, value: unknown): Record<string, ConfigValue> | string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "data must be an object of the card's fields.";
  const given = value as Record<string, unknown>;
  const extra = Object.keys(given).find((key) => !fields[key]);
  if (extra) return `The card has no field named ${extra}.`;
  const data: Record<string, ConfigValue> = {};
  for (const [key, field] of Object.entries(fields)) {
    const v = given[key];
    if (v === undefined || v === null) {
      if (field.required ?? field.default === undefined) return `data.${key} is required.`;
      data[key] = null;
      continue;
    }
    const checked = fieldValue(field, v);
    if (checked === undefined) return `data.${key} is not a valid ${field.type}.`;
    data[key] = checked as ConfigValue;
  }
  return JSON.stringify(data).length > CARD_DATA_LIMIT ? "The card's data is over 32 KB." : data;
}

/** Whether a form step has what it asks for: every field it names that is required has a value. */
function formDone(m: AbilityManifest, fields: readonly string[], values: Readonly<Record<string, ConfigValue>>): boolean {
  return fields.every((key) => {
    const field = m.config?.[key];
    const required = field?.required ?? field?.default === undefined;
    const v = values[key];
    return !required || (v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0));
  });
}

function fieldView(key: string, f: Field): FieldView {
  return {
    key,
    type: f.type,
    title: f.title ?? key,
    description: f.description ?? "",
    required: f.required ?? f.default === undefined,
    options: Array.isArray(f.options) ? f.options.map((o) => ({ value: o.value, label: o.label, description: o.description ?? "" })) : [],
    min: f.min ?? null,
    max: f.max ?? null,
    placeholder: f.placeholder ?? "",
  };
}

/** The Desk evaluates its own steps and uses the last report from the machine. Steps run in
 * order: one waits while an earlier step it needs is not done. */
export function setupView(m: AbilityManifest, config: Readonly<Record<string, ConfigValue>>, providers: readonly string[], report: SetupReport | null, owners: readonly string[] = []): SetupView {
  const values = configValues(m, config);
  const state = { config: values };
  const reported = new Map((report?.rows ?? []).map((r) => [`${r.step}\u0000${r.target ?? ""}`, r]));
  const labels = new Map(Object.values(report?.targets ?? {}).flat().map((t) => [t.id, t.label]));
  let blocked = false;
  const steps = m.setup.map((step): StepView => {
    const active = holds(step.when, state);
    const base = {
      id: step.id, kind: step.kind, title: step.title, why: step.why, optional: step.optional === true, per: step.per ?? null,
      connector: step.kind === "connect" ? step.connector : null, fields: step.kind === "form" ? step.fields : [],
      body: step.kind === "external" ? step.body : null, link: step.kind === "external" ? (step.link ?? null) : null,
    };
    const own = (done: boolean): StepState => (!active ? "skipped" : done ? "done" : blocked ? "waiting" : "todo");
    if (step.kind === "connect" || step.kind === "form") {
      const asOwner = step.kind === "connect" && (m.requires.connectors ?? []).some((c) => c.id === step.connector && c.as === "owner");
      const connected = step.kind === "connect" && providers.includes(step.connector) && (!asOwner || owners.includes(step.connector));
      const s = own(step.kind === "connect" ? connected : formDone(m, step.fields, values));
      if (s !== "done" && s !== "skipped" && !step.optional) blocked = true;
      const detail = step.kind === "connect" && asOwner && providers.includes(step.connector) && !owners.includes(step.connector) ? "Sign in to verify repository access." : null;
      return { ...base, rows: [{ target: null, label: null, state: s, detail }] };
    }
    const machine = (target: string | null): { state: StepState; detail: string | null } => {
      if (!active) return { state: "skipped", detail: null };
      const row = reported.get(`${step.id}\u0000${target ?? ""}`);
      if (blocked && (!row || row.state !== "done")) return { state: "waiting", detail: null };
      return row ? { state: row.state, detail: row.detail } : { state: "todo", detail: report ? null : "Not checked yet." };
    };
    if (step.per !== undefined) {
      const found = report?.targets[step.per] ?? [];
      return { ...base, rows: found.map((t) => ({ target: t.id, label: labels.get(t.id) ?? t.id, ...machine(t.id) })) };
    }
    const row = machine(null);
    if (row.state !== "done" && row.state !== "skipped" && !step.optional) blocked = true;
    return { ...base, rows: [{ target: null, label: null, ...row }] };
  });
  const ready = steps.filter((s) => s.per === null && !s.optional).every((s) => s.rows.every((r) => r.state === "done" || r.state === "skipped"));
  const targets = Object.entries(m.targets ?? {}).map(([kind, t]) => ({ kind, title: t.title, found: report?.targets[kind] ?? [] }));
  return { ready, steps, targets, checkedAt: report?.at ?? null };
}

/** The settings form: every config field but secrets, and the values on this bot. */
export function configView(m: AbilityManifest, config: Readonly<Record<string, ConfigValue>>): { fields: FieldView[]; values: Record<string, ConfigValue> } {
  const fields = Object.entries(m.config ?? {}).filter(([, f]) => f.type !== "secret").map(([key, f]) => fieldView(key, f));
  return { fields, values: configValues(m, config) };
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
const manualSkills = (m: AbilityManifest, unattended = true): ManualSkill[] =>
  skillsFor(m, unattended)
    .filter((s) => s.invoke === "manual" && s.label !== undefined)
    .map((s) => ({ name: skillName(s.use), group: m.name, label: s.label!, hint: s.hint ?? "", ask: s.ask ?? null, ...(s.unattended && { unattended: true }) }));

/** The actions whose condition holds on the bot's config, in the shapes a device can carry out. */
function actionViews(m: AbilityManifest, config: Readonly<Record<string, ConfigValue>>): ActionView[] {
  const state = { config: configValues(m, config) };
  return (m.actions ?? []).flatMap((a) =>
    holds(a.when, state) && ("send" in a.do || "compose" in a.do || "skill" in a.do || "open" in a.do) ? [{ id: a.id, label: a.label, where: a.where, do: a.do as ActionView["do"] }] : [],
  );
}

export interface Installed {
  version: string;
  enabled?: boolean;
  config?: Record<string, ConfigValue>;
}

export function activeManifest(id: string, installation: Installed): AbilityManifest | undefined {
  if (id === BUILT_IN || installation.enabled === false) return;
  return catalog().get(id);
}

export function composerFor(installed: ReadonlyMap<string, Installed>, unattended = true): ComposerOffers {
  const offers: ComposerOffers = { active: [], actions: [], skills: [] };
  for (const [id, item] of installed) {
    const m = activeManifest(id, item);
    if (!m) continue;
    offers.active.push(id);
    offers.actions.push(...actionViews(m, item.config ?? {}).filter((a) => a.where.includes("composer")));
    offers.skills.push(...manualSkills(m, unattended));
  }
  return offers;
}

export function abilityViews(installed: ReadonlyMap<string, Installed>, providers: readonly string[], reports: ReadonlyMap<string, SetupReport> = new Map(), owners: readonly string[] = []): AbilityView[] {
  return [...catalog().values()].filter((m) => m.id !== BUILT_IN).map((m) => {
    const own = installed.get(m.id);
    return {
      id: m.id,
      name: m.name,
      summary: m.summary,
      installed: own?.version ?? null,
      latest: m.version,
      needs: (m.requires.connectors ?? []).map((c) => ({ connector: c.id, why: c.why })),
      actions: own?.enabled === false ? [] : actionViews(m, own?.config ?? {}),
      skills: own && own.enabled !== false ? manualSkills(m) : [],
      uses: own?.enabled === false ? [] : m.skills.filter(s => !s.use.startsWith("./skills/")).map(s => ({ use: s.use, invoke: s.invoke ?? null })),
      config: own ? configView(m, own.config ?? {}) : null,
      setup: own && own.enabled !== false ? setupView(m, own.config ?? {}, providers, reports.get(m.id) ?? null, owners) : null,
    };
  });
}
