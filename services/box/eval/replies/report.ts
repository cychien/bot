import { randomInt } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { arms, compare, digest, engines, examples, key, plan, type RecordOfRun, screen } from "./experiment.ts";

const [dir, mode] = process.argv.slice(2);
if (!dir || !["blind", "score"].includes(mode)) throw new Error("Supply the run directory and either blind or score");
const runs: RecordOfRun[] = engines.flatMap(engine => plan(engine).map(job => {
  const run = JSON.parse(readFileSync(join(dir, key(job) + ".json"), "utf8"));
  if (key(run) !== key(job)) throw new Error("Wrong file for " + key(job));
  return run;
}));
const rows = compare(runs);
const save = (file: string, data: unknown) => writeFileSync(join(dir, file), JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
if (mode === "blind") {
  const keys = [];
  const pairs = [];
  for (const [i, row] of rows.entries()) {
    const { engine, suite, pass, id } = row;
    const jobs = runs.filter(r => r.engine === engine && r.suite === suite && r.pass === pass);
    const items = examples(jobs[0]);
    const index = items.findIndex(item => item.id === id);
    const order = [...jobs];
    for (let n = order.length - 1; n > 0; n--) {
      const j = randomInt(n + 1);
      [order[n], order[j]] = [order[j], order[n]];
    }
    keys.push({ number: i + 1, engine, suite, pass, id, order: order.map(r => r.arm) });
    pairs.push({ number: i + 1, request: items[index].request, replies: order.map(r => r.answers[index]) });
  }
  save("key.json", keys);
  save("blind.json", pairs);
} else {
  const usage = engines.flatMap(engine => arms.map(arm => {
    const batch = runs.filter(r => r.engine === engine && r.arm === arm);
    const times = batch.map(r => r.ms).sort((a, b) => a - b);
    return {
      engine, model: batch[0].model, effort: batch[0].effort, arm, batches: batch.length,
      outputTokens: batch.reduce((sum, r) => sum + r.outputTokens, 0),
      medianMs: (times[times.length / 2 - 1] + times[times.length / 2]) / 2,
    };
  }));
  const rubric = digest(readFileSync(new URL("./cases.ts", import.meta.url), "utf8"));
  console.log(JSON.stringify({ rubric, usage, results: screen(rows), rows }, null, 2));
}
