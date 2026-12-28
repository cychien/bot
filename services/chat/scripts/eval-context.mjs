import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const fixture = name => fileURLToPath(new URL("./context/" + name, import.meta.url));
const model = process.argv[2];
if (!model) throw new Error("Pass the directory with tokenizer.json and sentence_transformers_quantized.onnx.");
const bundle = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL(".", import.meta.url)),
    contents: `export { documents, chunks, rank } from "../src/discovery.ts";
      export { OperationCatalog } from "../src/operationCatalog.ts";
      export { described } from "../../gateway/src/operations.ts";`,
  },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { documents, chunks, rank, OperationCatalog, described } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const { documents: corpus, ...suites } = JSON.parse(readFileSync(fixture("cases.json"), "utf8"));
const items = Object.entries(corpus).map(([key, [kind, content]]) => {
  const body = kind === "skill" ? { description: content, files: [{ path: "SKILL.md", text: content }] }
    : kind === "memory" ? { title: key, text: content }
    : { title: key, prompt: content, enabled: true, trigger: { on: "schedule", cron: "0 9 * * 1-5", timezone: "UTC" } };
  return { key, kind, body };
});
const rows = [...chunks(documents("bot", items, new Set(), [], ["webhook", "mail"]))];
const operations = [...chunks(new OperationCatalog(described()).documents())];
suites.operations = JSON.parse(readFileSync(fixture("operations.json"), "utf8")).map(([key, query]) => ["operation", key, query]);
const allRows = [...rows, ...operations];
const inputs = [...allRows.map(d => [d.key, d.title, d.content].filter(Boolean).join("\n")), ...Object.values(suites).flat().map(c => c[2])];
const run = spawnSync("python3", [fixture("encode.py"), model], {
  input: JSON.stringify(inputs), encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["pipe", "pipe", "inherit"],
});
if (run.status !== 0) throw run.error ?? new Error("Embedding failed");
const vectors = JSON.parse(run.stdout).map(x => Float32Array.from(x));
for (const [i, row] of allRows.entries()) row.vector = vectors[i].buffer;
const lookup = new Map(inputs.map((text, i) => [text, vectors[i]]));
for (const [suite, cases] of Object.entries(suites)) {
  for (const mode of suite === "operations" ? ["lexical", "byKind"] : ["lexical", "hybrid", "byKind"]) {
    const misses = [];
    const positions = cases.map(([kind, key, query]) => {
      const pool = kind === "operation" ? operations : mode === "byKind" ? rows.filter(row => row.kind === kind) : rows;
      const result = rank({ query, kind: mode === "byKind" ? kind : undefined, limit: 5 }, pool, mode === "lexical" ? undefined : lookup.get(query));
      const pos = result.matches.findIndex(hit => hit.kind === kind && hit.key === key);
      if (pos < 0) misses.push(key);
      return pos < 0 ? Infinity : pos + 1;
    });
    const hits = k => positions.filter(pos => pos <= k).length;
    console.log(JSON.stringify({ suite, mode, total: cases.length, top1: hits(1), top3: hits(3), top5: hits(5), misses }));
    if (process.argv.includes("--check")) {
      if (mode === "byKind" && misses.length) process.exitCode = 1;
      if (mode === "hybrid" && misses.length > (suite === "heldOut" ? 1 : 0)) process.exitCode = 1;
      if (suite === "operations" && mode === "byKind" && hits(1) < Math.ceil(cases.length * 22 / 24)) process.exitCode = 1;
    }
  }
}
