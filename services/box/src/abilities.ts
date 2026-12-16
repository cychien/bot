// The abilities the owner installed on this bot, put on its machine: their skills selected in skit, which places them
// with its shared bundle and registers the hooks they bring, then their setup commands. An ability that goes runs its
// setup's removal and drops only the skit targets this box selected for it, so one the owner or the template selected
// stays; once none is left on a machine where the box brought skit, skit goes too, its hooks and shared bundle with it.
// skit never places the library's global instructions here: a bot's come from its settings.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { AbilityInstall } from "../../chat/src/abilities.ts";

export interface InstalledAbility {
  id: string;
  version: string;
  /** Its setup's removal commands, kept because the bundle that removes it no longer names them. */
  remove: string[][];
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
  /** The repository checkout this box runs from: where setup commands run, and skit's source when it has none. */
  checkout: string;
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

/** Brings the machine from `before` to `wanted`, saving the record after each step, so a step that fails is retried
 * by the next sync without losing which targets this box selected. Throws with the failed command's output. */
export async function applyAbilities(host: AbilityHost, before: AbilityRecord, wanted: AbilityInstall[], save: (record: AbilityRecord) => void): Promise<AbilityRecord> {
  const must = async (argv: string[]) => {
    const { code, output } = await host.run(argv, host.checkout);
    if (code !== 0) throw new Error(`${argv.join(" ")} exited with ${code}: ${output.trim().slice(-OUTPUT_LIMIT)}`);
  };
  const wantedById = new Map(wanted.map((a) => [a.id, a]));
  let abilities = before.abilities;
  for (const gone of before.abilities.filter((a) => !wantedById.has(a.id))) {
    for (const argv of gone.remove) await must(argv);
    abilities = abilities.filter((a) => a.id !== gone.id);
    save({ ...before, abilities });
  }

  const want = unique(wanted.flatMap((a) => a.skills));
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
  if (add.length || (skit.source && skit.instructions && !uninstalled)) {
    await must([...host.skit, "install", ...add, "--no-instructions", ...(skit.source ? [] : ["--source", host.checkout])]);
    ours ||= !skit.source;
  }
  const record = (): AbilityRecord => ({ abilities, targets: unique([...before.targets.filter((t) => want.includes(t)), ...add]), skit: ours });
  save(record());

  for (const ability of wanted) {
    if (abilities.some((a) => a.id === ability.id && a.version === ability.version)) continue;
    for (const step of ability.setup) await must(step.install);
    abilities = [...abilities.filter((a) => a.id !== ability.id), { id: ability.id, version: ability.version, remove: ability.setup.map((s) => s.remove) }];
    save(record());
  }
  return record();
}

export const spawnRun: Run = (argv, cwd) =>
  new Promise((resolve) => {
    let output = "";
    const child = spawn(argv[0]!, argv.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", (error) => resolve({ code: 127, output: error.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
