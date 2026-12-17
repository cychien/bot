// The ability manifest, format 1 (spec/ability.md): its types and how its conditions read. It imports nothing, so the
// box can use these types without the checker (abilityCheck.ts).

export type ConnectorId = "github" | "slack" | "google";
/** A config field's value, as it is stored and sent. */
export type ConfigValue = string | number | boolean | null | (string | number | boolean)[];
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
  | ({ command: string } & Record<string, unknown>)
  | { open: string }
  | ({ connector: ConnectorId; op: "approve" | "comment" } & Record<string, unknown>)
  | { resolve: string; note?: string }
  | { undo: number | Record<string, unknown> }
  | { decide: "allow" | "decline"; version: number | Record<string, unknown> };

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

/** A library skill's name, or a packaged skill's folder name. */
export function skillName(use: string): string {
  return use.startsWith("./skills/") ? use.slice("./skills/".length) : use;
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
export function configValues(m: AbilityManifest, set: Readonly<Record<string, ConfigValue>> = {}): Record<string, ConfigValue> {
  return Object.fromEntries(Object.entries(m.config ?? {}).filter(([, f]) => f.type !== "secret").map(([key, f]) => [key, set[key] ?? (f.default as ConfigValue | undefined) ?? null]));
}
