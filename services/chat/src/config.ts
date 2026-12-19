import { BUILT_IN } from "./abilityFormat.ts";
import { type AbilityInstall, type AbilityView, type Installed, activeManifest, catalog, installOf, parseConfig } from "./abilities.ts";
import { type AutomationBody, type AutomationRun, parseAutomation } from "./automations.ts";

export type SkillFile = { path: string; text: string };
export type Skill = { enabled?: boolean; description: string; files: SkillFile[] };
export type Profile = { name: string; job: string };
export type AbilityBody = Installed;
export type Item =
  | { kind: "profile"; key: ""; body: Profile }
  | { kind: "soul" | "instructions"; key: ""; body: { text: string } }
  | { kind: "skill"; key: string; body: Skill }
  | { kind: "automation"; key: string; body: AutomationBody }
  | { kind: "ability"; key: string; body: AbilityBody };

export type Change =
  | { op: "put"; item: Item }
  | { op: "remove"; kind: "skill" | "automation" | "ability"; key: string }
  | { op: "undo"; id: number };

export interface Version {
  id: number;
  kind: Item["kind"];
  key: string;
  version: number;
  at: number;
  removed: boolean;
  undoes: number | null;
  author: string;
  /** An automation set off by events rather than a schedule. */
  rule?: true;
  toggle?: { name: string; enabled: boolean };
  /** A skill or automation this version brought into being, or back after a removal. */
  added?: true;
  /** The catalog moved or retired this installation. Undo cannot restore the old manifest. */
  fixed?: true;
}

export interface Settings {
  scope: string;
  rev: number;
  synced: boolean;
  detail: string | null;
  items: Item[];
  history: Version[];
  activity?: { id: string; ability: string; text: string; at: number }[];
  /** When each of the bot's automations runs next and last ran; none for the shared scope. */
  runs: AutomationRun[];
  /** The bot's connectors and who besides the owner may ask through each; absent for the shared scope. */
  connections?: ConnectionInfo[];
  /** The catalog as this bot sees it: what is installed, and what it could add; absent for the shared scope. */
  abilities?: AbilityView[];
}

export interface ConnectionInfo {
  enabled?: boolean;
  pending?: boolean;
  proposal?: import("../../gateway/src/connectors/recipes.ts").Proposal;
  id: string;
  provider: string;
  label: string;
  canAsk: { id: string; name: string }[];
}

export interface BotBundle {
  rev: number;
  profile: Profile;
  /** The bot's soul, which every harness reads before its instructions. */
  soul: string;
  instructions: string;
  skills: (Skill & { name: string })[];
  /** The abilities installed, for the machine to put on and take off: their skills, hooks, setup, and features. */
  abilities: AbilityInstall[];
}

const name = /^[a-z0-9][a-z0-9-]{0,39}$/;
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function safePath(path: string) {
  return path.length <= 240 && path.split("/").every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/.test(part));
}

export function parseChange(scope: string, input: unknown): Change | string {
  if (!object(input)) return "Choose a setting to change.";
  if (input.op === "undo" && typeof input.id === "number" && Number.isSafeInteger(input.id)) return { op: "undo", id: input.id };
  if (input.op === "remove" && (input.kind === "skill" || input.kind === "automation" || input.kind === "ability") && typeof input.key === "string" && name.test(input.key)) {
    if (scope === "*" && input.kind === "automation") return "Routines belong to one bot.";
    if (scope === "*" && input.kind === "ability") return "Abilities belong to one bot.";
    if (input.kind === "ability" && (input.key === BUILT_IN || !catalog().has(input.key))) return "Only installed catalog abilities can be removed.";
    return { op: "remove", kind: input.kind, key: input.key };
  }
  if (input.op !== "put" || !object(input.item) || !object(input.item.body)) return "Invalid setting.";
  const { kind, key } = input.item;
  const body = input.item.body;
  if (scope === "*" && kind !== "instructions" && kind !== "skill") return "Only instructions and skills can be shared.";
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") return "Use true or false for enabled.";
  const status = body.enabled === false ? { enabled: false } : {};
  if (kind === "ability") {
    if (Object.keys(body).some((field) => !["enabled", "version", "config"].includes(field))) return "Only catalog abilities can be installed. Supply version, config and enabled only.";
    const manifest = typeof key === "string" ? catalog().get(key) : undefined;
    if (!manifest) return `There is no ability named ${String(key)}.`;
    if (manifest.id === BUILT_IN) return "Bucky's own ability is on every bot already.";
    const config = parseConfig(manifest, body.config);
    if (typeof config === "string") return config;
    return { op: "put", item: { kind, key: manifest.id, body: { version: manifest.version, ...status, ...(Object.keys(config).length ? { config } : {}) } } };
  }
  if (kind === "automation") {
    const automation = parseAutomation(String(key), body);
    if (typeof automation === "string") return automation;
    const { id, ...rest } = automation;
    return { op: "put", item: { kind, key: id, body: rest } };
  }
  if (kind === "skill") {
    if (typeof key !== "string" || !name.test(key)) return "Use up to 40 lowercase letters, numbers and dashes for a skill name.";
    if (!Array.isArray(body.files) || !body.files.length || body.files.length > 40) return "A skill needs 1 to 40 files.";
    const files: SkillFile[] = [];
    let bytes = 0;
    for (const file of body.files) {
      if (!object(file) || typeof file.path !== "string" || !safePath(file.path) || typeof file.text !== "string") return "Invalid skill file.";
      if (files.some(f => f.path.toLowerCase() === String(file.path).toLowerCase() || f.path.startsWith(file.path + "/") || String(file.path).startsWith(f.path + "/"))) return "Conflicting file names.";
      bytes += new TextEncoder().encode(file.text).length;
      if (bytes > 400_000) return "A skill cannot exceed 400,000 bytes.";
      files.push({ path: file.path, text: file.text });
    }
    const source = files.find(f => f.path === "SKILL.md")?.text;
    const front = source?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
    const description = front?.match(/^description:[ \t]*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
    if (!description) return "Add a description to the SKILL.md frontmatter.";
    return { op: "put", item: { kind, key, body: { files, description, ...status } } };
  }
  if (key !== "") return "Invalid setting key.";
  if (kind === "profile") {
    if (!text(body.name, 40) || !body.name.trim() || !text(body.job, 4000)) return "Enter a name of up to 40 characters and a job of up to 4,000 characters.";
    return { op: "put", item: { kind, key, body: { name: body.name.trim(), job: body.job.trim() } } };
  }
  if (kind === "instructions" || kind === "soul") {
    if (!text(body.text, 64_000)) return "Use up to 64,000 characters.";
    return { op: "put", item: { kind, key, body: { text: body.text } } };
  }
  return "Unknown setting.";
}

export function bundle(shared: Pick<Settings, "items">, own: Pick<Settings, "items" | "rev" | "scope">): BotBundle {
  const skills = new Map<string, Skill & { name: string }>();
  const instructions: string[] = [];
  const souls: string[] = [];
  const abilities: AbilityInstall[] = [];
  let profile = { name: own.scope, job: "" };
  for (const item of [...shared.items, ...own.items]) {
    if (item.kind === "skill") {
      if (item.body.enabled === false) skills.delete(item.key);
      else skills.set(item.key, { ...item.body, name: item.key });
    } else if (item.kind === "profile") profile = item.body;
    else if (item.kind === "ability") {
      const manifest = activeManifest(item.key, item.body);
      if (manifest) {
        abilities.push(installOf(manifest, item.body.config ?? {}));
        if (manifest.instructions) instructions.push(manifest.instructions);
      }
    } else if (item.kind === "soul") souls.push(item.body.text);
    else if (item.kind !== "automation") instructions.push(item.body.text);
  }
  return { rev: own.rev, profile, soul: souls.join("\n\n"), instructions: [profile.job, ...instructions].filter(Boolean).join("\n\n"), skills: [...skills.values()], abilities };
}
