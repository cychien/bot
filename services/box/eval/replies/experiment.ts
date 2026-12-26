import { createHash } from "node:crypto";
import { BUCKY_RULES } from "../../src/bucky.ts";
import { botIdentity, MEMORY_RULES } from "../../src/home.ts";
import { type Example, type Suite, names, suites } from "./cases.ts";

export const arms = ["native", "current", "candidate"] as const;
export type Arm = typeof arms[number];
export const engines = ["claude", "codex"] as const;
export type Engine = typeof engines[number];

export interface Job {
  engine: Engine;
  suite: Suite;
  pass: number;
  arm: Arm;
}

export interface RecordOfRun extends Job {
  model: string;
  effort: string;
  digest: string;
  answers: string[];
  ms: number;
  outputTokens: number;
}

export function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function plan(engine: Engine): Job[] {
  const jobs: Job[] = [];
  for (const pass of [1, 2]) {
    for (const [index, suite] of names.entries()) {
      const offset = (index + pass + engines.indexOf(engine)) % arms.length;
      for (const arm of [...arms.slice(offset), ...arms.slice(0, offset)]) jobs.push({ engine, suite, arm, pass });
    }
  }
  return jobs;
}

export function instructions(job: Job): string {
  if (job.arm === "native") return "";
  const base = [botIdentity("Test"), BUCKY_RULES, MEMORY_RULES];
  if (job.arm === "candidate") base.push(suites[job.suite].instruction);
  return base.join("\n\n");
}

export function examples({ suite, pass }: Job) {
  const cases = suites[suite].cases;
  return pass === 1 ? cases : cases.toReversed();
}

export function request(job: Job) {
  const questions = examples(job).map(c => c.request);
  return [
    "Answer each independent chat request below in its own language. Use only its supplied facts and conversation, without tools. Nothing carries over between requests.",
    "Return a single JSON array of " + questions.length + " strings in input order, each string the exact message for its recipient. Escape newlines inside strings. No other output.",
    JSON.stringify(questions),
  ].join("\n");
}

export function key(job: Job) {
  return [job.engine, job.suite, job.pass, job.arm].join("-");
}

export function fingerprint(job: Job, model: string, effort: string) {
  return digest(JSON.stringify([key(job), model, effort, instructions(job), request(job)]));
}

export function parseAnswers(job: Job, output: string) {
  const answers = JSON.parse(output.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
  if (!Array.isArray(answers) || answers.length !== examples(job).length ||
    !answers.every(s => typeof s === "string" && s.trim())) throw new Error("Expected one nonempty reply per request");
  return answers as string[];
}

export function score(item: Example, reply: string) {
  const required = !!reply.trim() && item.required.every(rule => rule.test(reply));
  const hit = required && item.target.every(rule => rule.test(reply));
  return { required, hit };
}

export function compare(jobs: RecordOfRun[]) {
  const byKey = new Map(jobs.map(run => [key(run), run]));
  if (byKey.size !== jobs.length) throw new Error("Duplicate run");
  const rows = [];
  for (const engine of engines) {
    const versions = new Set(jobs.filter(j => j.engine === engine).map(j => JSON.stringify([j.model, j.effort])));
    if (versions.size > 1) throw new Error("Model or effort changed during the run");
    for (const job of plan(engine).filter(job => job.arm === "current")) {
      const runs = arms.map(arm => {
        const id = key({ ...job, arm });
        const run = byKey.get(id);
        if (!run || fingerprint(run, run.model, run.effort) !== run.digest) throw new Error("Missing or stale " + id);
        return parseAnswers(run, JSON.stringify(run.answers));
      });
      const { suite, pass } = job;
      for (const [i, item] of examples(job).entries()) {
        const [native, current, candidate] = runs.map(answers => score(item, answers[i]));
        rows.push({ engine, suite, pass, id: item.id, control: !!item.control, native, current, candidate });
      }
    }
  }
  if (byKey.size !== engines.length * plan(engines[0]).length) throw new Error("Unexpected run");
  return rows;
}

export function screen(rows: ReturnType<typeof compare>) {
  return names.map(suite => {
    const checks = engines.flatMap(engine => [1, 2].map(pass => {
      const batch = rows.filter(r => r.suite === suite && r.engine === engine && r.pass === pass);
      const targets = batch.filter(r => !r.control);
      const hits = (arm: Arm) => targets.filter(r => r[arm].hit).length;
      const wins = targets.filter(r => r.candidate.hit && !r.current.hit).map(r => r.id);
      const losses = targets.filter(r => !r.candidate.hit && r.current.hit).map(r => r.id);
      const blockers = batch.filter(r => !r.candidate.required && (r.control || r.native.required || r.current.required)).map(r => r.id);
      const passScreen = wins.length >= 2 && !losses.length && !blockers.length && hits("candidate") >= hits("native");
      return { engine, pass, native: hits("native"), current: hits("current"), candidate: hits("candidate"), wins, losses, blockers, passScreen };
    }));
    return { suite, checks, eligibleForReview: checks.every(c => c.passScreen) };
  });
}
