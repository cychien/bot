// An ability's setup on this machine (spec/ability.md, Setup): its targets found as they are now, and each step the
// machine judges, judged from what is here now. A step is done when its check passes now, so a repository that
// appears later, however it got here, gets its own rows, and one set up by hand counts as set up. Every run of a step
// can happen again: the owner's Set up, the bot's setup tool, and a wake all come here and do the same thing.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AbilityInstall, BoxCommand, BoxStep } from "../../chat/src/abilities.ts";
import type { SetupReport, SetupRow, StepState } from "../../chat/src/wire.ts";
import type { Run } from "./abilities.ts";

export interface SetupHost {
  /** Runs a command from a folder, stopping it after `timeoutS`. */
  run: (argv: string[], cwd: string, timeoutS: number) => ReturnType<Run>;
  /** The checkout the packages are in. */
  checkout: string;
  /** Where the box keeps what each command step last did. */
  state: string;
  /** A step only the bot can do: open a tab and run `text` there. Says whether the Desk was reached. */
  turn: (ability: string, step: string, target: string | null, title: string, text: string) => boolean;
  /** Where the manual skills, and links to every other skill, are (manual.ts). */
  manual: string;
  now: () => number;
}

/** What one step last did on this machine, by `<step>` or `<step>\u0000<target>`. */
type Memory = Record<string, Record<string, { state: "done" | "failed" | "asked"; detail: string | null; at: number }>>;

/** How long a step the bot was asked to do counts as running before it can be asked again. */
const ASKED_MS = 2 * 3600_000;
const DETAIL_LIMIT = 600;

function last(output: string): string | null {
  const lines = output.trim().split("\n").filter(Boolean);
  return lines.length ? lines.at(-1)!.slice(-DETAIL_LIMIT) : null;
}

function memory(path: string): Memory {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Memory;
  } catch {
    return {};
  }
}

function remember(path: string, all: Memory): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(all));
  renameSync(`${path}.tmp`, path);
}

const key = (step: string, target: string | null) => (target === null ? step : `${step}\u0000${target}`);

/** `run` with `{name}` words filled: each parameter becomes one whole word. */
function argv(command: BoxCommand, params: Readonly<Record<string, string>>): string[] | null {
  const words: string[] = [];
  for (const word of command.run) {
    const whole = /^\{([a-z][a-zA-Z0-9]*)\}$/.exec(word);
    if (!whole) words.push(word);
    else if (params[whole[1]!] !== undefined) words.push(params[whole[1]!]!);
    else return null;
  }
  return words;
}

export interface SetupAsk {
  /** Run every step that can run now, instead of only looking. */
  run: boolean;
  /** Only this target's steps, when given. */
  target: string | null;
}

export class Setup {
  private readonly host: SetupHost;

  constructor(host: SetupHost) {
    this.host = host;
  }

  /** Looks at the ability's setup, and runs what can run when asked: steps run in order, each once the steps before it
   * are done, and a step marked `auto` runs without being asked. `machineDone` names the machine steps the box
   * already ran as it installed the ability. */
  async report(install: AbilityInstall, ask: SetupAsk, machineDone: readonly string[]): Promise<SetupReport> {
    const cwd = join(this.host.checkout, install.package);
    const all = memory(this.host.state);
    const mine = (all[install.id] ??= {});
    const targets: SetupReport["targets"] = {};
    for (const [kind, find] of Object.entries(install.targets)) {
      const found = await this.host.run(find.run, cwd, find.timeoutS);
      targets[kind] = found.code === 0 ? parseTargets(found.output) : [];
    }
    const rows: SetupRow[] = [];
    const steps = install.steps.filter((s): s is BoxStep => s.kind !== "connect" && s.kind !== "form");
    // The Desk's own steps (connect, form) come before the machine's in every manifest Bucky has; the setup screen
    // shows a machine step waiting on one that is not done, and Set up is offered only once they are.
    let blocked = false;
    for (const step of steps.filter((s) => s.per === null)) {
      const row = await this.step(install, step, null, null, cwd, mine, ask, blocked, machineDone);
      rows.push(row);
      if (row.state !== "done" && row.state !== "skipped" && !step.optional) blocked = true;
    }
    for (const [kind, found] of Object.entries(targets)) {
      for (const t of found) {
        let held = blocked;
        for (const step of steps.filter((s) => s.per === kind)) {
          const row = await this.step(install, step, t.id, kind, cwd, mine, ask, held, machineDone);
          rows.push(row);
          if (row.state !== "done" && row.state !== "skipped" && !step.optional) held = true;
        }
      }
    }
    remember(this.host.state, all);
    return { at: this.host.now(), targets, rows };
  }

  private async step(install: AbilityInstall, step: BoxStep, target: string | null, kind: string | null, cwd: string, mine: Memory[string], ask: SetupAsk, blocked: boolean, machineDone: readonly string[]): Promise<SetupRow> {
    const row = (state: StepState, detail: string | null = null): SetupRow => ({ step: step.id, target, state, detail });
    if (!step.active) return row("skipped");
    if (step.per === null && step.kind === "command" && machineDone.includes(step.id)) return row("done");
    const params: Record<string, string> = kind && target ? { [kind]: target } : {};
    const remembered = mine[key(step.id, target)];
    const check = async (): Promise<{ done: boolean; detail: string | null }> => {
      if (!step.check) return { done: remembered?.state === "done", detail: remembered?.state === "failed" ? remembered.detail : null };
      const words = argv(step.check, params);
      if (!words) return { done: false, detail: "Its check needs a parameter it was not given." };
      const result = await this.host.run(words, cwd, step.check.timeoutS);
      return { done: result.code === 0, detail: result.code === 0 ? null : last(result.output) };
    };
    const now = await check();
    if (now.done) {
      mine[key(step.id, target)] = { state: "done", detail: null, at: this.host.now() };
      return row("done");
    }
    if (blocked) return row("waiting");
    const asked = remembered?.state === "asked" && this.host.now() - remembered.at < ASKED_MS;
    // A target's own Set up also runs the steps every target needs first.
    const wanted = (ask.run && (ask.target === null || target === null || ask.target === target)) || step.auto;
    if (!wanted) return asked ? row("running") : row(remembered?.state === "failed" ? "failed" : "todo", now.detail);
    if (step.kind === "external") return row("todo", now.detail);
    if (step.kind === "agent") {
      if (asked) return row("running");
      const text = step.prompt
        ? target === null ? step.prompt : `${step.prompt}\n\nDo it for ${target}.`
        : `Follow the skill in ${join(this.host.manual, step.skill!, "SKILL.md")} for this: ${target ?? "this machine"}`;
      if (!this.host.turn(install.id, step.id, target, `Set up ${target === null ? install.id : target.split("/").at(-1)}`, text)) return row("todo", "Bucky could not be reached to start it; try again.");
      mine[key(step.id, target)] = { state: "asked", detail: null, at: this.host.now() };
      return row("running");
    }
    const words = step.command ? argv(step.command, params) : null;
    if (!words) return row("failed", "Its command needs a parameter it was not given.");
    const result = await this.host.run(words, cwd, step.command!.timeoutS);
    const done = result.code === 0;
    mine[key(step.id, target)] = { state: done ? "done" : "failed", detail: done ? null : last(result.output), at: this.host.now() };
    return row(done ? "done" : "failed", done ? null : last(result.output));
  }
}

/** A find command's output: a JSON list of `{id, label}`, anything else as nothing found. */
function parseTargets(output: string): { id: string; label: string }[] {
  try {
    const list = JSON.parse(output) as unknown;
    if (!Array.isArray(list)) return [];
    return list.flatMap((t) => (t && typeof t === "object" && typeof t.id === "string" && t.id ? [{ id: t.id, label: typeof t.label === "string" && t.label ? t.label : t.id }] : [])).slice(0, 200);
  } catch {
    return [];
  }
}

const SAID: Record<StepState, string> = {
  done: "done",
  todo: "not done",
  running: "in progress in a tab of its own",
  failed: "failed",
  waiting: "waiting on an earlier step",
  skipped: "not needed",
};

/** A report as the bot reads it: what was found, and every step that is not done, with why. */
export function setupSummary(report: SetupReport): string {
  const found = Object.entries(report.targets).map(([kind, list]) => `${kind}: ${list.length ? list.map((t) => t.label).join(", ") : "none found"}`);
  const open = report.rows.filter((r) => r.state !== "done" && r.state !== "skipped");
  const lines = open.map((r) => `- ${r.step}${r.target ? ` (${r.target})` : ""}: ${SAID[r.state]}${r.detail ? `: ${r.detail}` : ""}`);
  return [...found, open.length ? "Not done yet:" : "Every step is done.", ...lines].join("\n");
}
