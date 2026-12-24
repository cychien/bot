// The checks of the bot's automations (chat/src/checks.ts). Each try gets a folder of its own, so a failed one leaves
// nothing behind. The Desk asks again after a lost link, so answers are kept for a while.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as pause } from "node:timers/promises";
import { type BoxFrame, CHECK_OUTPUT_LIMIT, CHECK_STATE_LIMIT, type DeskFrame, cut } from "../../chat/src/wire.ts";

export type CheckAsk = Extract<DeskFrame, { t: "check" }>;
export type CheckAnswer = Extract<BoxFrame, { t: "checked" }>;

const AT_ONCE = 4;
const TRY_MS = 2 * 60_000;
const AGAIN_MS = 10_000;
/** How long what a check left running may hold on to its output. */
const LEFTOVER_MS = 500;
const ANSWERS_KEPT = 50;
const FAILED_CHARS = 4_000;

interface Host {
  cwd: string;
  /** The environment the bot's own shell has, less what signs a model in. */
  env: () => Promise<NodeJS.ProcessEnv>;
  answer: (answer: CheckAnswer) => void;
  changed: () => void;
  tryMs?: number;
  againMs?: number;
}

type Result = { output: string; state: string } | { output: string; error: string; again: boolean };

export class Checks {
  private readonly host: Host;
  private readonly asked = new Set<string>();
  private readonly answers = new Map<string, CheckAnswer>();
  private readonly running = new Set<() => void>();
  private readonly line: (() => void)[] = [];
  private free = AT_ONCE;

  constructor(host: Host) {
    this.host = host;
  }

  busy(): boolean {
    return this.asked.size > 0;
  }

  async run(ask: CheckAsk): Promise<void> {
    const known = this.answers.get(ask.id);
    if (known) return this.host.answer(known);
    if (this.asked.has(ask.id)) return;
    this.asked.add(ask.id);
    this.host.changed();
    if (this.free > 0) this.free--;
    else await new Promise<void>((turn) => this.line.push(turn));
    try {
      const answer = await this.check(ask);
      this.answers.set(ask.id, answer);
      if (this.answers.size > ANSWERS_KEPT) this.answers.delete(this.answers.keys().next().value!);
      this.host.answer(answer);
    } finally {
      this.asked.delete(ask.id);
      const next = this.line.shift();
      if (next) next();
      else this.free++;
      this.host.changed();
    }
  }

  close(): void {
    for (const kill of this.running) kill();
  }

  private async check(ask: CheckAsk): Promise<CheckAnswer> {
    let result = await this.attempt(ask);
    if ("again" in result && result.again) {
      await pause(this.host.againMs ?? AGAIN_MS);
      result = await this.attempt(ask);
    }
    const answer = { t: "checked" as const, id: ask.id, output: result.output };
    return "error" in result ? { ...answer, error: result.error } : { ...answer, state: result.state };
  }

  private async attempt(ask: CheckAsk): Promise<Result> {
    const folder = await mkdtemp(join(tmpdir(), "bucky-check-"));
    const [program, state, event] = ["check", "state", "event.json"].map((name) => join(folder, name)) as [string, string, string];
    try {
      await Promise.all([writeFile(program, ask.script), writeFile(state, ask.state), ask.event !== undefined && writeFile(event, ask.event)]);
      const env = { ...(await this.host.env()), STATE_FILE: state, ...(ask.event !== undefined && { EVENT_FILE: event }), ...(ask.timezone && { TZ: ask.timezone }) };
      const ended = await this.start([...interpreter(ask.script), program], env);
      if (ended.problem) return { output: ended.failed, error: ended.problem, again: ended.again };
      const left = await readFile(state, "utf8").catch(() => "");
      if (left.length > CHECK_STATE_LIMIT) {
        return { output: ended.failed, error: `It left more than ${CHECK_STATE_LIMIT.toLocaleString("en-US")} characters in its state file.`, again: false };
      }
      return { output: cut(ended.printed, CHECK_OUTPUT_LIMIT), state: left };
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  private start(argv: string[], env: NodeJS.ProcessEnv): Promise<{ printed: string; failed: string; problem: string | null; again: boolean }> {
    const tryMs = this.host.tryMs ?? TRY_MS;
    return new Promise((resolve) => {
      const child = spawn(argv[0]!, argv.slice(1), { cwd: this.host.cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      const out = new Printed(child.stdout);
      const err = new Printed(child.stderr);
      let late = false;
      const kill = () => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // it is over already
        }
      };
      const timer = setTimeout(() => {
        late = true;
        kill();
      }, tryMs);
      this.running.add(kill);
      const end = (problem: string | null, again: boolean) => {
        clearTimeout(timer);
        this.running.delete(kill);
        resolve({ printed: out.start, failed: [out.end, err.end].map((text) => text.trim()).filter(Boolean).join("\n"), problem, again });
      };
      child.on("error", (error: NodeJS.ErrnoException) => end(`It could not start (${error.code ?? error.message}).`, false));
      child.on("exit", () => {
        kill();
        setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
        }, LEFTOVER_MS);
      });
      child.on("close", (code, signal) => {
        if (late) end(`It was stopped after ${Math.round(tryMs / 60_000)} minutes.`, false);
        else if (signal) end(`It was killed (${signal}).`, true);
        else end(code === 0 ? null : `It ended with exit code ${code}.`, true);
      });
    });
  }
}

/** `start` keeps one character over the limit, so that `cut` can tell there was more. */
class Printed {
  start = "";
  end = "";

  constructor(stream: Readable) {
    stream.setEncoding("utf8").on("data", (chunk: string) => {
      const text = chunk.replaceAll("\0", "");
      this.start += text.slice(0, Math.max(0, CHECK_OUTPUT_LIMIT + 1 - this.start.length));
      this.end = (this.end + text).slice(-FAILED_CHARS).replace(/^[\uDC00-\uDFFF]/, "");
    });
  }
}

/** Reads a script's first line as Linux does, which passes on one argument at most. */
function interpreter(script: string): string[] {
  const named = /^#![ \t]*(\S+)(?:[ \t]+(.*\S))?/.exec(script);
  return named ? [named[1]!, ...(named[2] ? [named[2]] : [])] : ["bash"];
}
