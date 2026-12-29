// The bot's settings from the Desk (its profile, shared role, abilities, memories, and skills): pulled as one
// bundle whenever the Desk names a newer revision, and written into the bot's home, ~/.agents, which every harness
// reads (home.ts). Claude Code finds the skills through links in ~/.claude/skills.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AbilityInstall } from "../../chat/src/abilities.ts";
import type { BotBundle } from "../../chat/src/config.ts";
import type { BoxFrame } from "../../chat/src/wire.ts";
import { type AbilityHost, type AbilityRecord, NO_ABILITIES, applyAbilities, manualSkills } from "./abilities.ts";
import { BUCKY_RULES } from "./bucky.ts";
import { freshFetch } from "./freshfetch.ts";
import { ownerOnly } from "./invocation.ts";
import { type BotHome, MEMORY_RULES, botHome, botIdentity, writeAtomic, writeSkill } from "./home.ts";
import { type ManualSkills, mirrorManual } from "./manual.ts";

export type SyncedReport = Extract<BoxFrame, { t: "synced" }>;

export interface SyncPaths {
  /** ~/.agents/box/bundle.json: the revision held, the skills this box wrote, and the abilities it installed. */
  manifest: string;
  home: BotHome;
  /** ~/.claude/skills, where a link to each skill lets Claude Code find it. */
  claudeSkills: string;
  /** Where an earlier box wrote the instructions for Claude Code alone; removed now that every harness reads home. */
  oldRules: string;
}

/** Raised when a home is laid out in another way. New words in the rules count by themselves. */
const HOME_LAYOUT = 28;
export const HOME_VERSION = createHash("sha256").update(JSON.stringify([HOME_LAYOUT, BUCKY_RULES, MEMORY_RULES])).digest("hex");
const NATIVE_SKILL_LIMIT = 128;
const NATIVE_DESCRIPTION_LIMIT = 12_000;

interface Manifest {
  homeVersion: string;
  rev: number;
  skills: string[];
  abilities: AbilityRecord;
  /** The abilities the bundle installs, as the Desk sent them, for their setup (setup.ts). */
  installs?: AbilityInstall[];
}

const DETAIL_LIMIT = 600;

export function syncPaths(home: string, boxHome: string): SyncPaths {
  return { manifest: join(boxHome, "bundle.json"), home: botHome(home), claudeSkills: join(home, ".claude", "skills"), oldRules: join(home, ".claude", "rules", "bucky.md") };
}

export function configUrl(desk: URL): URL {
  const url = new URL("/v1/box/config", desk);
  url.protocol = desk.protocol === "wss:" ? "https:" : "http:";
  return url;
}

function readManifest(path: string): Manifest {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<Manifest>;
    return {
      rev: Number.isSafeInteger(value.rev) ? value.rev! : 0,
      homeVersion: String(value.homeVersion ?? ""),
      skills: Array.isArray(value.skills) ? value.skills.filter((s) => typeof s === "string") : [],
      abilities: value.abilities && Array.isArray(value.abilities.abilities) && Array.isArray(value.abilities.targets) ? { ...value.abilities, skit: value.abilities.skit === true } : NO_ABILITIES,
      installs: Array.isArray(value.installs) ? value.installs : [],
    };
  } catch {
    return { homeVersion: "", rev: 0, skills: [], abilities: NO_ABILITIES, installs: [] };
  }
}

function saveAbilities(path: string, abilities: AbilityRecord): void {
  writeAtomic(path, JSON.stringify({ ...readManifest(path), abilities } satisfies Manifest));
}

function packageIsLinked(link: string, target: string): boolean {
  return !!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(link) === target;
}

function syncPackages(home: BotHome, checkout: string, previous: AbilityInstall[], active: AbilityInstall[]) {
  const root = join(home.root, "abilities");
  for (const { id } of previous) {
    if (active.some(a => a.id === id)) continue;
    rmSync(join(root, id, "package"), { force: true });
    rmSync(join(root, id, "config.json"), { force: true });
  }
  for (const install of active) {
    const dir = join(root, install.id);
    writeAtomic(join(dir, "config.json"), JSON.stringify(install.config ?? {}));
    const link = join(dir, "package");
    const target = join(checkout, install.package);
    if (packageIsLinked(link, target)) continue;
    if (present(link) && !lstatSync(link).isSymbolicLink()) throw new Error(`Cannot replace a local package at ${link}`);
    rmSync(link, { force: true });
    symlinkSync(target, link, "dir");
  }
}

function skillExamples(skills: BotBundle["skills"]) {
  const examples = new Map<string, string>();
  for (const { name, description } of skills) {
    const family = name.replace(/[0-9]+/g, "#");
    if (!examples.has(family)) examples.set(family, name + " " + JSON.stringify(description.slice(0, 100)));
  }
  let text = "";
  for (const example of examples.values()) {
    if (text.length + example.length > 1200) break;
    text += "\n" + example;
  }
  return text;
}

function skillDirectory(skills: BotBundle["skills"], deferred: boolean) {
  if (!skills.length) return "";
  const keys = skills.map(s => s.name).join("\n");
  const maxChars = 3200;
  const location = deferred ? " Installed files and relative scripts are under ~/.agents/manual/<key>/." : "";
  if (keys.length > maxChars) {
    const examples = deferred ? " Selected installed skills:" + skillExamples(skills) : "";
    return `The owner has ${skills.length} workflows and manuals in search_context (kind skill). When a request matches a skill below, call list_settings({"kind":"skill","key":"<key>"}) and follow its SKILL.md before answering. This works in read-only sessions. For other internal procedures or formats, search by topic first.${location}${examples}`;
  }
  const budget = Math.min(120, Math.floor(1600 / skills.length));
  const lines = skills.map(({ name, description }) => {
    if (budget < 12 || name === description) return name;
    const hint = description.length > budget ? description.slice(0, budget) + "…" : description;
    return name + " " + JSON.stringify(hint);
  });
  const directory = lines.join("\n");
  return 'Bucky skill directory. For a matching workflow, call list_settings({"kind":"skill","key":"<key>"}) directly and follow its SKILL.md. For other internal procedures or formats, search_context by topic before answering. Never guess from names.' + location + "\n" + (directory.length <= maxChars ? directory : keys);
}

/** Write `bundle` over what the previous one wrote. A skill this box did not write (the library's, or one of the
 * owner's own on their laptop) is left alone, and named in the result when it differs, so the owner learns why their
 * skill of the same name does not show. */
export function applyBundle(paths: SyncPaths, bundle: BotBundle): string | null {
  const before = readManifest(paths.manifest);
  const owned = new Set(before.skills);
  const manual: ManualSkills = manualSkills(before.abilities);
  const packaged: Record<string, string> = {};
  for (const ability of bundle.abilities ?? []) {
    for (const skill of ability.skills) {
      if (!skill.use.startsWith("./skills/")) continue;
      const name = skill.use.slice("./skills/".length);
      delete manual[name];
      packaged[name] = ability.id;
    }
  }
  const installed: BotBundle["skills"] = [];
  const skipped: string[] = [];
  for (const skill of bundle.skills) {
    const dir = join(paths.home.skills, skill.name);
    const link = join(paths.claudeSkills, skill.name);
    if (!owned.has(skill.name) && (present(dir) || present(link))) {
      if (!holds(present(dir) ? dir : link, skill.files)) skipped.push(skill.name);
      continue;
    }
    if (ownerOnly(skill.files)) {
      manual[skill.name] = skill.files;
      continue;
    }
    delete manual[skill.name];
    installed.push(skill);
  }
  // Keep siblings together so relative imports still resolve in either layout.
  const deferred = installed.length > NATIVE_SKILL_LIMIT || installed.reduce((n, s) => n + s.description.length, 0) > NATIVE_DESCRIPTION_LIMIT;
  const written: string[] = [];
  for (const { name, files } of installed) {
    if (deferred) {
      manual[name] = files;
      continue;
    }
    const dir = join(paths.home.skills, name);
    writeSkill(dir, files);
    linkSkill(join(paths.claudeSkills, name), dir);
    written.push(name);
  }
  for (const name of before.skills) {
    if (written.includes(name)) continue;
    rmSync(join(paths.home.skills, name), { recursive: true, force: true });
    rmSync(join(paths.claudeSkills, name), { recursive: true, force: true });
  }
  const instructions = [botIdentity(bundle.profile.name), bundle.instructions, skillDirectory(installed, deferred), BUCKY_RULES, MEMORY_RULES].filter(Boolean).join("\n\n");
  writeAtomic(paths.home.agents, `${instructions}\n`);
  rmSync(join(paths.home.root, "SOUL.md"), { force: true });
  mirrorManual(paths.home, manual, packaged);
  rmSync(paths.oldRules, { force: true });
  writeAtomic(paths.manifest, JSON.stringify({ homeVersion: HOME_VERSION, rev: bundle.rev, skills: written, abilities: before.abilities, installs: bundle.abilities ?? [] } satisfies Manifest));
  return skipped.length ? `Skipped skills the library already installs: ${skipped.join(", ")}.` : null;
}

/** The abilities this machine holds, each with the machine steps its install already ran. */
export function installedAbilities(manifest: string): { install: AbilityInstall; machineDone: string[] }[] {
  const held = readManifest(manifest);
  return (held.installs ?? []).map((install) => {
    const ran = held.abilities.abilities.some((a) => a.id === install.id && a.version === install.version);
    return { install, machineDone: ran ? install.machine.map((m) => m.id) : [] };
  });
}

/** A path that exists, a dangling link included. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Replaces whatever is at `link` (an earlier box wrote the skill there itself) with a link to `dir`. */
function linkSkill(link: string, dir: string): void {
  rmSync(link, { recursive: true, force: true });
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(dir, link, "dir");
}

function holds(dir: string, files: readonly { path: string; text: string }[]): boolean {
  return files.every((file) => {
    try {
      return readFileSync(join(dir, file.path), "utf8") === file.text;
    } catch {
      return false;
    }
  });
}

/** Brings this machine to the revision the Desk names: one pull at a time, the newest revision asked for next. */
export class ConfigSync {
  private held: number;
  private running: Promise<void> | null = null;
  private wanted = 0;
  private readonly paths: SyncPaths;
  private readonly source: { url: URL; token: string };
  private readonly report: (frame: SyncedReport) => void;
  private readonly applied: () => void;
  private readonly fetcher: typeof fetch;
  private readonly abilities: AbilityHost | null;

  /** `abilities` null leaves abilities off this machine, for a box that cannot run skit. */
  constructor(paths: SyncPaths, source: { url: URL; token: string }, report: (frame: SyncedReport) => void, applied: () => void, fetcher: typeof fetch = freshFetch, abilities: AbilityHost | null = null) {
    this.paths = paths;
    this.source = source;
    this.report = report;
    this.applied = applied;
    this.fetcher = fetcher;
    this.abilities = abilities;
    const manifest = readManifest(paths.manifest);
    const moved = abilities?.packages && manifest.installs?.some(install => {
      const link = join(paths.home.root, "abilities", install.id, "package");
      return !packageIsLinked(link, join(abilities.packages!, install.package));
    });
    this.held = manifest.homeVersion === HOME_VERSION && !moved ? manifest.rev : 0;
  }

  busy(): boolean {
    return this.running !== null;
  }

  /** The revision this machine runs, 0 while it changes. */
  get rev(): number {
    return this.busy() ? 0 : this.held;
  }

  need(rev: number): void {
    if (rev <= this.held && this.running === null) {
      this.report({ t: "synced", rev: this.held, ok: true, detail: null });
      return;
    }
    this.wanted = Math.max(this.wanted, rev);
    this.running ??= this.pull().finally(() => {
      this.running = null;
    });
  }

  private async fetchBundle(): Promise<BotBundle> {
    for (let attempt = 0; ; attempt++) {
      const signal = AbortSignal.timeout(10_000);
      try {
        const res = await this.fetcher(this.source.url, {
          headers: { authorization: `Bearer ${this.source.token}`, "x-bucky-context": "search" }, signal,
        });
        if (res.ok) return (await res.json()) as BotBundle;
        await res.body?.cancel();
        if (attempt === 0 && res.status >= 500) continue;
        throw new Error(`the Desk answered ${res.status}`);
      } catch (error) {
        if (attempt || !(signal.aborted || error instanceof TypeError || (error as Error).name === "TimeoutError")) throw error;
      }
    }
  }

  private async pull(): Promise<void> {
    while (this.wanted > this.held) {
      const asked = this.wanted;
      try {
        const bundle = await this.fetchBundle();
        if (this.abilities && bundle.abilities) {
          const before = readManifest(this.paths.manifest);
          await applyAbilities(this.abilities, before.abilities, bundle.abilities, (record) => saveAbilities(this.paths.manifest, record));
          syncPackages(this.paths.home, this.abilities.packages ?? this.abilities.checkout, before.installs ?? [], bundle.abilities);
        }
        const detail = applyBundle(this.paths, bundle);
        this.held = bundle.rev;
        this.applied();
        this.report({ t: "synced", rev: bundle.rev, ok: true, detail });
        if (bundle.rev < asked) return;
      } catch (error) {
        this.report({ t: "synced", rev: asked, ok: false, detail: `Could not apply settings: ${(error as Error).message}`.slice(0, DETAIL_LIMIT) });
        return;
      }
    }
  }
}
