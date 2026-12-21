// The abilities the owner installed on this bot, put on its machine (spec/ability.md). Each one's skills are resolved
// against the library in this box's checkout: a bundle names every skill in it, and a later entry overrides how an
// earlier one's skill is invoked. Skills the agent may reach for on its own are selected in skit, which places them in
// ~/.agents/skills with its shared bundle and registers the hooks they bring. Skills only the owner starts go to
// ~/.agents/manual, where no harness looks (manual.ts). Then the steps that only prepare the machine run, from the
// package's folder. An ability that goes runs those steps' undo and drops only the skit targets this box selected for
// it, so one the owner or the template selected stays; once none is left on a machine where the box brought skit, skit
// goes too, its hooks and shared bundle with it. skit never places the library's global instructions here: a bot's
// come from its settings.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AbilityInstall } from "../../chat/src/abilities.ts";
import type { SkillEntry } from "../../chat/src/abilityFormat.ts";
import { manualOnly } from "./invocation.ts";
import { writeAtomic } from "./home.ts";
import { abilityFiles } from "./runtime/abilityFiles.ts";

export function preparePackages(): string {
  const root = resolve(import.meta.dirname, "../../..");
  for (const [file, text] of Object.entries(abilityFiles)) {
    const path = join(root, file);
    if (!existsSync(path) || readFileSync(path, "utf8") !== text) writeAtomic(path, text);
  }
  return root;
}

export interface InstalledAbility {
  id: string;
  version: string;
  /** Its machine steps' undo, kept because the bundle that removes it no longer names them. */
  remove: string[][];
  /** Where `remove` runs, in the checkout; an ability installed before packages ran from the checkout itself. */
  package?: string;
  /** Its manual skills, by name, and where each one's folder is. */
  manual?: Record<string, string>;
}

export interface AbilityRecord {
  abilities: InstalledAbility[];
  /** skit targets this box selected, which no one had selected before. */
  targets: string[];
  /** This box installed skit on the machine, which had none. */
  skit: boolean;
}

export const NO_ABILITIES: AbilityRecord = { abilities: [], targets: [], skit: false };

export type Run = (argv: string[], cwd: string) => Promise<{ code: number; output: string }>;

export interface AbilityHost {
  /** skit's command line. */
  skit: string[];
  /** skit's state.json, which names what is selected and where skills come from. */
  skitState: string;
  /** The checkout used for skit and library skills. */
  checkout: string;
  packages?: string;
  run: Run;
}

const OUTPUT_LIMIT = 400;

function skitState(path: string): { source: boolean; selections: string[]; instructions: boolean } {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as { source?: unknown; selections?: unknown; instructions_on?: unknown };
    const selections = Array.isArray(data.selections) ? data.selections.filter((s): s is string => typeof s === "string") : [];
    return { source: Boolean(data.source), selections, instructions: data.instructions_on !== false };
  } catch {
    return { source: false, selections: [], instructions: false };
  }
}

const unique = (values: string[]) => [...new Set(values)];

export interface Library {
  /** Each skill's folder, by name. */
  skills: Map<string, string>;
  /** Each bundle's skills. */
  bundles: Map<string, string[]>;
}

/** The library in `checkout`: `skills/<bundle>/<name>/SKILL.md`. */
export function library(checkout: string): Library {
  const skills = new Map<string, string>();
  const bundles = new Map<string, string[]>();
  const root = join(checkout, "skills");
  for (const bundle of existsSync(root) ? readdirSync(root).sort() : []) {
    let entries: string[];
    try {
      entries = readdirSync(join(root, bundle)).sort();
    } catch {
      continue;
    }
    const names = entries.filter((name) => existsSync(join(root, bundle, name, "SKILL.md")));
    for (const name of names) skills.set(name, join(root, bundle, name));
    if (names.length) bundles.set(bundle, names);
  }
  return { skills, bundles };
}

function manualByDefault(dir: string): boolean {
  try {
    return manualOnly(readFileSync(join(dir, "SKILL.md"), "utf8"));
  } catch {
    return false;
  }
}

export interface ResolvedSkills {
  /** Library skills the agent may reach for: skit targets. */
  auto: string[];
  /** Skills only the owner starts, and where each one's folder is. */
  manual: Record<string, string>;
}

/** What an ability's skill entries put on the machine. Throws naming an entry the library or the package lacks. */
export function resolveSkills(entries: readonly SkillEntry[], lib: Library, packageDir: string): ResolvedSkills {
  const chosen = new Map<string, { dir: string; manual: boolean; packaged: boolean }>();
  for (const entry of entries) {
    if (entry.use.startsWith("./skills/")) {
      const name = entry.use.slice("./skills/".length);
      const dir = join(packageDir, "skills", name);
      if (!existsSync(join(dir, "SKILL.md"))) throw new Error(`${entry.use} has no SKILL.md in the package`);
      chosen.set(name, { dir, manual: entry.invoke ? entry.invoke === "manual" : manualByDefault(dir), packaged: true });
      continue;
    }
    const names = lib.bundles.get(entry.use) ?? (lib.skills.has(entry.use) ? [entry.use] : null);
    if (!names) throw new Error(`no library skill or bundle is named ${entry.use}`);
    for (const name of names) {
      const dir = lib.skills.get(name)!;
      chosen.set(name, { dir, manual: entry.invoke ? entry.invoke === "manual" : manualByDefault(dir), packaged: false });
    }
  }
  const auto: string[] = [];
  const manual: Record<string, string> = {};
  for (const [name, skill] of chosen) {
    if (skill.manual) manual[name] = skill.dir;
    else if (skill.packaged) throw new Error(`./skills/${name}: a skill a package brings can only be manual for now, because skit places only the library's`);
    else auto.push(name);
  }
  return { auto, manual };
}

/** Brings the machine from `before` to `wanted`, saving the record after each step, so a step that fails is retried
 * by the next sync without losing which targets this box selected. Throws with the failed command's output. */
export async function applyAbilities(host: AbilityHost, before: AbilityRecord, wanted: AbilityInstall[], save: (record: AbilityRecord) => void): Promise<AbilityRecord> {
  const must = async (argv: string[], cwd = host.checkout) => {
    const { code, output } = await host.run(argv, cwd);
    if (code !== 0) throw new Error(`${argv.join(" ")} exited with ${code}: ${output.trim().slice(-OUTPUT_LIMIT)}`);
  };
  const needsLibrary = wanted.some(a => a.skills.some(s => !s.use.startsWith("./skills/")));
  const lib = needsLibrary ? library(host.checkout) : { skills: new Map(), bundles: new Map() };
  const packages = host.packages ?? host.checkout;
  const resolved = new Map(wanted.map((a) => [a.id, resolveSkills(a.skills, lib, join(packages, a.package))]));
  const wantedById = new Map(wanted.map((a) => [a.id, a]));
  let abilities = before.abilities;
  for (const gone of before.abilities.filter((a) => !wantedById.has(a.id))) {
    for (const argv of gone.remove) await must(argv, gone.package ? join(packages, gone.package) : host.checkout);
    abilities = abilities.filter((a) => a.id !== gone.id);
    save({ ...before, abilities });
  }

  const want = unique(wanted.flatMap((a) => resolved.get(a.id)!.auto));
  const skit = skitState(host.skitState);
  let ours = before.skit && skit.source;
  const uninstalled = ours && want.length === 0 && skit.selections.every((t) => before.targets.includes(t));
  if (uninstalled) {
    await must([...host.skit, "uninstall"]);
    ours = false;
  } else {
    const drop = before.targets.filter((t) => !want.includes(t) && skit.selections.includes(t));
    if (drop.length) await must([...host.skit, "remove", ...drop]);
  }
  const add = want.filter((t) => !skit.selections.includes(t));
  if (add.length || (want.length > 0 && skit.source && skit.instructions && !uninstalled)) {
    await must([...host.skit, "install", ...add, "--no-instructions", ...(skit.source ? [] : ["--source", host.checkout])]);
    ours ||= !skit.source;
  }
  const record = (): AbilityRecord => ({ abilities, targets: unique([...before.targets.filter((t) => want.includes(t)), ...add]), skit: ours });
  save(record());

  for (const ability of wanted) {
    const manual = resolved.get(ability.id)!.manual;
    const had = abilities.find((a) => a.id === ability.id);
    if (had && had.version === ability.version && JSON.stringify(had.manual ?? {}) === JSON.stringify(manual)) continue;
    const cwd = join(packages, ability.package);
    for (const step of ability.machine) await must(step.run, cwd);
    const installed: InstalledAbility = { id: ability.id, version: ability.version, remove: ability.machine.flatMap((s) => (s.undo ? [s.undo] : [])), package: ability.package, manual };
    abilities = [...abilities.filter((a) => a.id !== ability.id), installed];
    save(record());
  }
  return record();
}

/** Every manual skill the installed abilities bring, by name. */
export function manualSkills(record: AbilityRecord): Record<string, string> {
  return Object.assign({}, ...record.abilities.map((a) => a.manual ?? {}));
}

/** Runs `argv` from `cwd`, killed after `timeoutS` when given; its output is stdout and stderr together. */
export const spawnRun = (argv: string[], cwd: string, timeoutS?: number, env = process.env): ReturnType<Run> =>
  new Promise((resolve) => {
    let output = "";
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const timer = timeoutS === undefined ? null : setTimeout(() => {
      output += `\nStopped after ${timeoutS}s.`;
      child.kill("SIGKILL");
    }, timeoutS * 1000);
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", (error) => resolve({ code: 127, output: error.message }));
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, output });
    });
  });
