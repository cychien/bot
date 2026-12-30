import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { prepare, withDesk } from "./initiative/desk.mjs";
import { cases, challenges, publicCases, withWeb } from "./initiative/fixtures.mjs";
import { selectModels, evaluate } from "./initiative/models.mjs";
import { measure, summarize } from "./initiative/score.mjs";

const { values } = parseArgs({ options: {
  model: { type: "string" }, question: { type: "string" },
  effort: { type: "string", default: "low" },
  live: { type: "boolean" }, web: { type: "boolean" }, out: { type: "string" },
  bare: { type: "boolean" }, report: { type: "string" }, blind: { type: "string" }, reviews: { type: "string" },
  before: { type: "string" }, cases: { type: "string" }, engines: { type: "string" }, repeat: { type: "string", default: "1" },
} });
if ((values.blind || values.reviews) && (!values.report || (values.blind && values.reviews))) {
  throw Error("Use --report <directory> with either --blind <new file> or --reviews <file>.");
}
if (values.report) {
  await summarize(values.report, values);
  process.exit(0);
}
if (values.question !== undefined && !values.web) throw Error("Use --question with --web for a public search.");
const tasks = values.web ? publicCases(values.question) : { ...cases, ...challenges };
const selected = values.cases?.split(",") ?? Object.keys(values.web ? tasks : cases);
const models = selectModels(values.engines?.split(","), values.model);
const engines = Object.keys(models);
const repeat = Number(values.repeat);
if (!["low", "medium", "high"].includes(values.effort) || !values.live || !values.out || !Number.isInteger(repeat) || repeat < 1 || repeat > 10 ||
  (values.bare && (!values.web || values.before)) ||
  new Set(selected).size !== selected.length || selected.some(id => !Object.hasOwn(tasks, id))) {
  throw Error("Use --report <directory> offline. Real model quota requires --live --out <new directory>. Optional --before <trusted checkout>, --cases <ids>, --engines codex,claude, --model <name> for a single engine, --effort low|medium|high, --repeat 1..10, --web [--question <public text>] for public search or --web --bare for the CLI alone.");
}
await mkdir(values.out, { mode: 0o700 });
const versions = values.bare ? { bare: null } : { current: await prepare() };
if (values.before) versions.before = await prepare(resolve(values.before));
const queue = [];
for (let trial = 1; trial <= repeat; trial++) {
  for (const [i, id] of selected.entries()) {
    for (const [j, engine] of engines.entries()) {
      const order = Object.keys(versions);
      if ((i + j + trial) % 2) order.reverse();
      for (const version of order) queue.push({ version, engine, id, trial });
    }
  }
}
const turns = queue.reduce((n, test) => n + (tasks[test.id].reply ? 2 : 1), 0);
console.log("Up to " + turns + " model turns");
async function worker(engine) {
  const model = models[engine];
  const run = bot => evaluate(engine, bot, !!values.web, values.effort, model);
  for (const test of queue.filter(item => item.engine === engine)) {
    const { id, version, trial } = test;
    const task = tasks[id];
    const name = [engine, version, id, trial].join(".");
    const record = { ...test, model, effort: values.effort, started: new Date().toISOString(), prompt: task.ask, nativeWeb: !!values.web };
    try {
      const result = version === "bare"
        ? { calls: [], cards: [], ...await run({ input: task.ask, urls: {} }) }
        : await withDesk(versions[version], task, bot =>
          values.web ? run(bot) : withWeb(bot, task, run));
      Object.assign(record, result);
      const { seconds, prompts, localCalls, webActions } = measure(record);
      console.log(name, seconds + "s", prompts + " prompts", localCalls + " local calls", webActions + " web actions");
    } catch (error) {
      record.error = String(error);
      process.exitCode = 1;
      console.error(name, record.error.slice(0, 180));
    }
    await writeFile(resolve(values.out, name + ".json"), JSON.stringify(record, null, 2), { flag: "wx", mode: 0o600 });
    if (record.error) return;
  }
}
await Promise.all(engines.map(worker));
await summarize(values.out);
