// Checks ability packages (spec/ability.md): everything checkManifest does, then what needs the package's folder and
// the library beside it. One line per problem, naming the fix; exit 1 when there is any.
//
//   node services/chat/scripts/check-ability.ts abilities/<id> [abilities/<id> ...]
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { AbilityManifest } from "../src/abilityFormat.ts";
import { checkManifest } from "../src/abilityCheck.ts";

const SCRIPT = /^[\w./-]+\.(py|sh|js|mjs|ts)$/;

interface Library {
  /** Skill and bundle names. */
  names: Set<string>;
  /** Each skill's folder. */
  skills: Map<string, string>;
  bundles: Map<string, string[]>;
}

function library(root: string): Library {
  const names = new Set<string>();
  const folders = new Map<string, string>();
  const bundles = new Map<string, string[]>();
  const skills = join(root, "skills");
  for (const bundle of existsSync(skills) ? readdirSync(skills) : []) {
    let entries: string[] = [];
    try {
      entries = readdirSync(join(skills, bundle));
    } catch {
      continue;
    }
    const inside = entries.filter((name) => existsSync(join(skills, bundle, name, "SKILL.md")));
    if (inside.length) {
      names.add(bundle);
      bundles.set(bundle, inside);
    }
    for (const name of inside) {
      names.add(name);
      folders.set(name, join(skills, bundle, name));
    }
  }
  return { names, skills: folders, bundles };
}

const ALWAYS = "shared";

function siblings(m: AbilityManifest, lib: Library, pkg: string): string[] {
  const placed = new Set<string>();
  const packaged = new Set<string>();
  for (const entry of m.skills) {
    if (entry.use.startsWith("./skills/")) packaged.add(entry.use.slice("./skills/".length));
    else for (const name of lib.bundles.get(entry.use) ?? [entry.use]) placed.add(name);
  }
  const shared = new Set(lib.bundles.get(ALWAYS));
  const problems: string[] = [];
  const references = (dir: string) => {
    const text = readFileSync(join(dir, "SKILL.md"), "utf8");
    return new Set([...text.matchAll(/\.\.\/([a-z0-9][a-z0-9-]*)\//g)].map(x => x[1]!));
  };
  for (const name of placed) {
    for (const sibling of references(lib.skills.get(name)!)) {
      if (!placed.has(sibling) && !shared.has(sibling)) problems.push(`skills: ${name} uses ../${sibling}/, which this ability does not bring; add it to skills`);
    }
  }
  for (const name of packaged) {
    for (const sibling of references(join(pkg, "skills", name))) {
      const file = join("skills", sibling, "SKILL.md");
      if (!inside(pkg, file) || !existsSync(join(pkg, file))) problems.push(`skills: ${name} uses ../${sibling}/, but ${file} is missing from the package`);
    }
  }
  return problems;
}

function inside(pkg: string, path: string): boolean {
  const full = resolve(pkg, path);
  return !relative(pkg, full).startsWith("..") && (!existsSync(full) || !relative(realpathSync(pkg), realpathSync(full)).startsWith(".."));
}

export function checkPackage(pkg: string, root: string): string[] {
  const file = join(pkg, "ability.json");
  if (!existsSync(file)) return [`${file}: no ability.json`];
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return [`${file}: ${(error as Error).message}`];
  }
  const views: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const card of Object.values((manifest as { cards?: Record<string, { view?: unknown }> }).cards ?? {})) {
    if (typeof card.view !== "string") continue;
    if (!inside(pkg, card.view)) problems.push(`${card.view}: outside the package`);
    else if (existsSync(join(pkg, card.view))) views[card.view] = JSON.parse(readFileSync(join(pkg, card.view), "utf8"));
  }
  problems.push(...checkManifest(manifest, views));
  if (problems.length) return problems.map((p) => `${file}: ${p}`);
  const m = manifest as AbilityManifest;
  if (`${m.id}` !== pkg.split("/").filter(Boolean).at(-1)) problems.push(`id: "${m.id}" must be the package's folder name`);
  const lib = library(root);
  const known = lib.names;
  for (const [i, entry] of m.skills.entries()) {
    if (entry.use.startsWith("./skills/")) {
      if (!inside(pkg, join(entry.use, "SKILL.md")) || !existsSync(join(pkg, entry.use, "SKILL.md"))) problems.push(`skills[${i}]: ${entry.use} has no SKILL.md in the package`);
    } else if (!known.has(entry.use)) problems.push(`skills[${i}]: the library has no skill or bundle named ${entry.use}`);
  }
  for (const [id, command] of Object.entries(m.commands ?? {})) {
    for (const word of command.run.slice(1)) {
      if (!SCRIPT.test(word)) continue;
      if (!inside(pkg, word)) problems.push(`commands.${id}: ${word} is outside the package`);
      else if (!existsSync(join(pkg, word))) problems.push(`commands.${id}: ${word} is not in the package`);
    }
  }
  if (!problems.length) problems.push(...siblings(m, lib, pkg));
  return problems.map((p) => `${file}: ${p}`);
}

if (import.meta.main) {
  const root = resolve(dirname(new URL(import.meta.url).pathname), "..", "..", "..");
  const problems = process.argv.slice(2).flatMap((pkg) => checkPackage(resolve(pkg), root));
  for (const line of problems) console.log(line);
  process.exit(problems.length ? 1 : 0);
}
