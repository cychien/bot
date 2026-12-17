// The ability manifest, format 1 (spec/ability.md): its types, and every check that needs no files. The shape is
// checked against spec/ability.schema.json itself, so the schema stays the one source; the rest (what each part names
// exists, views use only the catalog and reach only known state) is checked here. The checker CLI adds the checks
// that read the package's folder.
import { Validator } from "@cfworker/json-schema";
import schema from "../../../spec/ability.schema.json" with { type: "json" };

export type ConnectorId = "github" | "slack" | "google";
export type Condition = boolean | Condition[] | { $state: string; not?: boolean; eq?: unknown; neq?: unknown; gt?: unknown; gte?: unknown; lt?: unknown; lte?: unknown };

export interface Option {
  value: string | number | boolean;
  label: string;
  description?: string;
}

export interface Field {
  type: "text" | "longtext" | "number" | "toggle" | "choice" | "list" | "secret";
  title?: string;
  description?: string;
  required?: boolean;
  default?: unknown;
  max?: number;
  min?: number;
  step?: number;
  pattern?: string;
  placeholder?: string;
  options?: Option[] | { from: "github.repos" | "slack.channels" | "google.calendars" };
}

interface StepBase {
  id: string;
  title: string;
  why: string;
  when?: Condition;
  optional?: boolean;
  per?: string;
  auto?: boolean;
}

export type Step =
  | (StepBase & { kind: "connect"; connector: ConnectorId })
  | (StepBase & { kind: "form"; fields: string[] })
  | (StepBase & { kind: "command"; command: string; undo?: string })
  | (StepBase & { kind: "agent"; prompt?: string; skill?: string; check: string })
  | (StepBase & { kind: "external"; body: string; link?: string; check: string });

export interface SkillEntry {
  use: string;
  invoke?: "manual" | "auto";
  label?: string;
  hint?: string;
  ask?: string;
}

export interface Command {
  run: string[];
  params?: Record<string, { type: "text" | "number" | "toggle" | "choice" | "list"; required?: boolean }>;
  env?: Record<string, string>;
  timeout_s?: number;
}

export type Effect =
  | { send: string }
  | { compose: string }
  | { skill: string; input?: string }
  | { command: string; params?: Record<string, unknown> }
  | { open: string }
  | { connector: ConnectorId; op: "approve" | "comment"; params?: Record<string, unknown> }
  | { resolve: string; note?: string }
  | { undo: number | Record<string, unknown> };

export interface Action {
  id: string;
  label: string;
  where: ("composer" | "menu")[];
  do: Effect;
  when?: Condition;
}

export interface ViewElement {
  type: string;
  props?: Record<string, unknown>;
  children?: string[];
  visible?: Condition;
  repeat?: { statePath: string | { $item: string }; key?: string };
  on?: Record<string, Binding | Binding[]>;
}

export interface Binding {
  action: string;
  params?: Record<string, unknown>;
  confirm?: { title: string; message: string; variant?: "default" | "danger" };
}

export interface View {
  root: string;
  elements: Record<string, ViewElement>;
}

export interface Card {
  title: string;
  data: Record<string, Field>;
  outcomes?: string[];
  view: string | View;
}

export interface AbilityManifest {
  format: 1;
  id: string;
  version: string;
  name: string;
  summary: string;
  description?: string;
  icon?: string;
  requires: { connectors?: { id: ConnectorId; as?: "bot" | "owner"; why: string }[]; host?: "land"[] };
  config?: Record<string, Field>;
  setup: Step[];
  targets?: Record<string, { title: string; find: string }>;
  skills: SkillEntry[];
  instructions?: string;
  commands?: Record<string, Command>;
  actions?: Action[];
  cards?: Record<string, Card>;
}

/** The ability every bot has, the only one that may use `undo`. */
export const BUILT_IN = "bucky";

const STATE_ROOTS = ["data", "config", "card", "result", "ui"];
const PLACEHOLDER = /\{([^{}]+)\}/g;
const validator = new Validator(schema as object, "2020-12", false);

/** Every problem with a manifest whose views are inline or given in `views` by path, as "where: what to fix". */
export function checkManifest(value: unknown, views: Readonly<Record<string, unknown>> = {}): string[] {
  const shape = validator.validate(value);
  if (!shape.valid) return shapeProblems(shape.errors);
  const m = value as AbilityManifest;
  const problems: string[] = [];
  const commands = m.commands ?? {};
  const config = m.config ?? {};
  const targets = m.targets ?? {};
  const connectors = new Set((m.requires.connectors ?? []).map((c) => c.id));
  const skills = new Set(m.skills.map((s) => skillName(s.use)));
  const manual = new Set(m.skills.filter((s) => s.invoke === "manual").map((s) => skillName(s.use)));
  const command = (where: string, id: string | undefined, param?: string) => {
    if (id === undefined) return;
    if (!commands[id]) problems.push(`${where}: no command "${id}"; declare it under commands`);
    else if (param && !commands[id]!.params?.[param]) problems.push(`${where}: command "${id}" runs once per target, so it must declare the parameter "${param}"`);
  };

  const stepIds = new Set<string>();
  for (const [i, step] of m.setup.entries()) {
    const at = `setup[${i}] (${step.id})`;
    if (stepIds.has(step.id)) problems.push(`${at}: another step has this id`);
    stepIds.add(step.id);
    if (step.per !== undefined && !targets[step.per]) problems.push(`${at}: no target "${step.per}"; declare it under targets`);
    if (step.kind === "connect" && !connectors.has(step.connector)) problems.push(`${at}: ${step.connector} is not in requires.connectors`);
    if (step.kind === "form") for (const f of step.fields) if (!config[f]) problems.push(`${at}: no config field "${f}"`);
    if (step.kind === "command") {
      command(at, step.command, step.per);
      command(`${at} undo`, step.undo, step.per);
    }
    if (step.kind === "agent" || step.kind === "external") command(`${at} check`, step.check, step.per);
    if (step.kind === "agent" && step.skill !== undefined && !skills.has(step.skill)) problems.push(`${at}: skill "${step.skill}" is not in skills`);
  }
  for (const [name, target] of Object.entries(targets)) command(`targets.${name}`, target.find);

  for (const [id, c] of Object.entries(commands)) {
    for (const word of c.run) {
      const whole = /^\{([a-z][a-zA-Z0-9]*)\}$/.exec(word);
      if (whole) {
        if (!c.params?.[whole[1]!]) problems.push(`commands.${id}: {${whole[1]}} is not a declared parameter`);
      } else if (/[{}]/.test(word)) problems.push(`commands.${id}: "${word}" puts a parameter inside other text; a parameter must be a whole word`);
    }
    for (const [name, field] of Object.entries(c.env ?? {})) if (!config[field]) problems.push(`commands.${id}.env.${name}: no config field "${field}"`);
  }
  for (const [key, field] of Object.entries(config)) {
    if (field.type === "secret" && Object.values(commands).every((c) => !Object.values(c.env ?? {}).includes(key))) {
      problems.push(`config.${key}: a secret reaches the machine only through a command's env; no command names it`);
    }
  }

  const effect = (where: string, e: Effect, card: Card | null) => {
    if ("skill" in e && !manual.has(e.skill)) problems.push(`${where}: "${e.skill}" is not a manual skill of this ability`);
    if ("command" in e) command(where, e.command);
    if ("resolve" in e && (!card || !(card.outcomes ?? []).includes(e.resolve))) problems.push(`${where}: resolve "${e.resolve}" is not an outcome of its card`);
    if ("undo" in e && m.id !== BUILT_IN) problems.push(`${where}: only Bucky's own ability may undo a change to the settings`);
    for (const text of Object.values(e)) if (typeof text === "string") placeholders(where, text);
  };
  const placeholders = (where: string, text: string) => {
    for (const [, path] of text.matchAll(PLACEHOLDER)) {
      if (!STATE_ROOTS.slice(0, 3).includes(path!.split(".")[0]!)) problems.push(`${where}: {${path}} must start at data, config, or card`);
    }
  };

  const actionIds = new Set<string>();
  for (const [i, a] of (m.actions ?? []).entries()) {
    if (actionIds.has(a.id)) problems.push(`actions[${i}]: another action has the id "${a.id}"`);
    actionIds.add(a.id);
    if ("resolve" in a.do) problems.push(`actions[${i}] (${a.id}): resolve closes a card, so it belongs on a card's button`);
    else effect(`actions[${i}] (${a.id})`, a.do, null);
  }

  for (const [id, card] of Object.entries(m.cards ?? {})) {
    const view = typeof card.view === "string" ? views[card.view] : card.view;
    if (view === undefined) {
      problems.push(`cards.${id}.view: ${card.view} is not in the package`);
      continue;
    }
    checkView(`cards.${id}.view`, view, card, effect, problems);
  }
  return problems;
}

const ACTIONS: Record<string, string> = {
  "bucky.send": "send",
  "bucky.compose": "compose",
  "bucky.skill": "skill",
  "bucky.command": "command",
  "bucky.open": "open",
  "bucky.connector": "connector",
  "bucky.resolve": "resolve",
  "bucky.undo": "undo",
};

function checkView(where: string, value: unknown, card: Card, effect: (where: string, e: Effect, card: Card) => void, problems: string[]): void {
  const shape = validator.validate({ format: 1, id: "v", version: "0.0.0", name: "v", summary: "v", requires: {}, setup: [], skills: [], cards: { v: { title: "v", data: {}, view: value } } });
  if (!shape.valid) {
    problems.push(...shapeProblems(shape.errors).map((p) => `${where}: ${p.replace(/^cards\.v\.view\.?/, "")}`));
    return;
  }
  const view = value as View;
  if (!view.elements[view.root]) problems.push(`${where}: the root "${view.root}" is not an element`);
  for (const [key, element] of Object.entries(view.elements)) {
    const at = `${where}.elements.${key}`;
    for (const child of element.children ?? []) if (!view.elements[child]) problems.push(`${at}: child "${child}" is not an element`);
    for (const path of statePaths(element)) {
      if (!STATE_ROOTS.includes(path.split("/")[1] ?? "")) problems.push(`${at}: ${path} must start at /${STATE_ROOTS.join(", /")}`);
    }
    for (const [event, bound] of Object.entries(element.on ?? {})) {
      for (const binding of Array.isArray(bound) ? bound : [bound]) {
        if (binding.action === "setState") continue;
        const key = ACTIONS[binding.action];
        if (!key) continue;
        effect(`${at}.on.${event}`, { [key]: binding.params?.[key], ...binding.params } as Effect, card);
      }
    }
  }
}

function statePaths(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(statePaths);
  if (!value || typeof value !== "object") return [];
  const found: string[] = [];
  for (const [key, inner] of Object.entries(value)) {
    if ((key === "$state" || key === "$bindState") && typeof inner === "string") found.push(inner);
    else if (key === "statePath" && typeof inner === "string") found.push(inner);
    else found.push(...statePaths(inner));
  }
  return found;
}

/** A library skill's name, or a packaged skill's folder name. */
export function skillName(use: string): string {
  return use.startsWith("./skills/") ? use.slice("./skills/".length) : use;
}

const COMPOSITE = new Set(["properties", "$ref", "allOf", "anyOf", "oneOf", "if", "then", "else", "items", "prefixItems", "propertyNames", "false"]);

/** One line per place the shape breaks: the most specific error there, so the fix it names is the one to make. */
function shapeProblems(errors: readonly { instanceLocation: string; error: string; keyword: string }[]): string[] {
  const found = new Map<string, string>();
  const at = (location: string) => location.replace(/^#\/?/, "").replaceAll("/", ".") || "the manifest";
  for (const e of errors) {
    if (e.keyword === "additionalProperties") {
      const extra = /Property "([^"]+)"/.exec(e.error)?.[1];
      const where = at(e.instanceLocation);
      if (extra) found.set(where === "the manifest" ? extra : `${where}.${extra}`, "not a field here; remove it");
      continue;
    }
    if (COMPOSITE.has(e.keyword)) continue;
    const where = at(e.instanceLocation);
    if (!found.has(where)) found.set(where, e.error);
  }
  if (!found.size && errors.length) found.set(at(errors[0]!.instanceLocation), errors[0]!.error);
  return [...found].map(([where, error]) => `${where}: ${error}`);
}

/** A json-render visibility condition over `state`: a list means all of them; one operator per condition, `not`
 * inverting it. */
export function holds(condition: Condition | undefined, state: unknown): boolean {
  if (condition === undefined || condition === true) return true;
  if (condition === false) return false;
  if (Array.isArray(condition)) return condition.every((c) => holds(c, state));
  const value = pointer(state, condition.$state);
  const ops: [keyof typeof condition, (v: unknown, o: unknown) => boolean][] = [
    ["eq", (v, o) => v === o],
    ["neq", (v, o) => v !== o],
    ["gt", (v, o) => (v as number) > (o as number)],
    ["gte", (v, o) => (v as number) >= (o as number)],
    ["lt", (v, o) => (v as number) < (o as number)],
    ["lte", (v, o) => (v as number) <= (o as number)],
  ];
  const op = ops.find(([key]) => key in condition);
  const result = op ? op[1](value, condition[op[0]]) : Boolean(value) && !(Array.isArray(value) && value.length === 0);
  return condition.not ? !result : result;
}

/** RFC 6901: "/a/b" in `value`. */
export function pointer(value: unknown, path: string): unknown {
  let at = value;
  for (const token of path.split("/").slice(1).map((t) => t.replaceAll("~1", "/").replaceAll("~0", "~"))) {
    if (at === null || typeof at !== "object") return undefined;
    at = (at as Record<string, unknown>)[token];
  }
  return at;
}

/** Each config field's value: what is set, else its default. */
export function configValues(m: AbilityManifest, set: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return Object.fromEntries(Object.entries(m.config ?? {}).filter(([, f]) => f.type !== "secret").map(([key, f]) => [key, set[key] ?? f.default ?? null]));
}
