import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { engines, type Engine, type RecordOfRun, fingerprint, instructions, key, parseAnswers, plan, request } from "./experiment.ts";
import { answer, checkLogin } from "./model.ts";

const [folder, provider, model, effort, confirm] = process.argv.slice(2);
if (!folder || !engines.includes(provider as Engine) || !model || !effort || confirm !== "--run")
  throw new Error("Supply an output directory, CLI, model, effort and --run. Uses 36 subscription requests per CLI.");
const engine = provider as Engine;
const dir = resolve(folder);
mkdirSync(dir, { mode: 0o700, recursive: true });
checkLogin(engine, dir);
for (const job of plan(engine)) {
  const name = key(job);
  const file = join(dir, name + ".json");
  const digest = fingerprint(job, model, effort);
  if (existsSync(file)) {
    if (JSON.parse(readFileSync(file, "utf8")).digest !== digest) throw new Error("Changed experiment. Choose a new directory.");
    continue;
  }
  const cwd = mkdtempSync(join(tmpdir(), "reply-"));
  try {
    const start = Date.now();
    const { output, outputTokens } = answer(engine, model, effort, cwd, instructions(job), request(job));
    const answers = parseAnswers(job, output);
    const result: RecordOfRun = { ...job, model, effort, digest, answers, outputTokens, ms: Date.now() - start };
    writeFileSync(file, JSON.stringify(result), { flag: "wx", mode: 0o600 });
    console.log(name, result.ms, result.outputTokens);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
