// The bot's settings from the Desk (its profile, soul, the account's and its own instructions and skills): pulled as one
// bundle whenever the Desk names a newer revision, and written where Claude Code reads them at start.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BotBundle } from "../../chat/src/config.ts";
import type { BoxFrame } from "../../chat/src/wire.ts";
import { type AbilityHost, type AbilityRecord, NO_ABILITIES, applyAbilities } from "./abilities.ts";
import { BUCKY_RULES } from "./bucky.ts";

export type SyncedReport = Extract<BoxFrame, { t: "synced" }>;

export interface SyncPaths {
  /** ~/.agents/box/bundle.json: the revision held, the skills this box wrote, and the abilities it installed. */
  manifest: string;
  /** ~/.claude/rules/bucky.md: Claude Code loads every user rule into each session it starts. */
  rules: string;
  /** ~/.claude/skills */
  skills: string;
}

interface Manifest {
  rev: number;
  skills: string[];
  abilities: AbilityRecord;
}

const DETAIL_LIMIT = 600;

export function syncPaths(home: string, boxHome: string): SyncPaths {
  return { manifest: join(boxHome, "bundle.json"), rules: join(home, ".claude", "rules", "bucky.md"), skills: join(home, ".claude", "skills") };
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
      skills: Array.isArray(value.skills) ? value.skills.filter((s) => typeof s === "string") : [],
      abilities: value.abilities && Array.isArray(value.abilities.abilities) && Array.isArray(value.abilities.targets) ? { ...value.abilities, skit: value.abilities.skit === true } : NO_ABILITIES,
    };
  } catch {
    return { rev: 0, skills: [], abilities: NO_ABILITIES };
  }
}

function saveAbilities(path: string, abilities: AbilityRecord): void {
  writeAtomic(path, JSON.stringify({ ...readManifest(path), abilities } satisfies Manifest));
}

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}

/** Write `bundle` over what the previous one wrote. A skill folder this box did not write (the library's) is left alone,
 * and named in the result when it differs, so the owner learns why their skill of the same name does not show. */
export function applyBundle(paths: SyncPaths, bundle: BotBundle): string | null {
  const before = readManifest(paths.manifest);
  const owned = new Set(before.skills);
  const written: string[] = [];
  const skipped: string[] = [];
  for (const skill of bundle.skills) {
    const dir = join(paths.skills, skill.name);
    if (existsSync(dir) && !owned.has(skill.name)) {
      if (!holds(dir, skill.files)) skipped.push(skill.name);
      continue;
    }
    rmSync(dir, { recursive: true, force: true });
    for (const file of skill.files) writeAtomic(join(dir, file.path), file.text);
    written.push(skill.name);
  }
  for (const name of before.skills) if (!written.includes(name)) rmSync(join(paths.skills, name), { recursive: true, force: true });
  const instructions = [`# ${bundle.profile.name}`, bundle.instructions, BUCKY_RULES].filter(Boolean).join("\n\n");
  writeAtomic(paths.rules, `${instructions}\n`);
  writeAtomic(paths.manifest, JSON.stringify({ rev: bundle.rev, skills: written, abilities: before.abilities } satisfies Manifest));
  return skipped.length ? `Skipped skills the library already installs: ${skipped.join(", ")}.` : null;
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
  constructor(paths: SyncPaths, source: { url: URL; token: string }, report: (frame: SyncedReport) => void, applied: () => void, fetcher: typeof fetch = fetch, abilities: AbilityHost | null = null) {
    this.paths = paths;
    this.source = source;
    this.report = report;
    this.applied = applied;
    this.fetcher = fetcher;
    this.abilities = abilities;
    this.held = readManifest(paths.manifest).rev;
  }

  busy(): boolean {
    return this.running !== null;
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

  private async pull(): Promise<void> {
    while (this.wanted > this.held) {
      const asked = this.wanted;
      try {
        const res = await this.fetcher(this.source.url, { headers: { authorization: `Bearer ${this.source.token}` } });
        if (!res.ok) throw new Error(`the Desk answered ${res.status}`);
        const bundle = (await res.json()) as BotBundle;
        if (this.abilities && bundle.abilities) {
          await applyAbilities(this.abilities, readManifest(this.paths.manifest).abilities, bundle.abilities, (record) => saveAbilities(this.paths.manifest, record));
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
