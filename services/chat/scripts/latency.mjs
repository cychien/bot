import { strict as assert } from "node:assert";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import WebSocket from "ws";
import { start } from "../../box/src/main.ts";

const { values } = parseArgs({ options: { series: { type: "boolean" }, samples: { type: "string", default: "25" }, output: { type: "string" } } });
const count = Number(values.samples);
assert(Number.isInteger(count) && count >= 1 && count <= 500);
const chat = resolve(import.meta.dirname, "..");
const fake = (name) => resolve(chat, "../box/test/fake-" + name + ".mjs");
const root = mkdtempSync(join(tmpdir(), "bucky-latency-"));
const bot = "brew-site";
const origin = "https://bench.example";
const samples = [];

async function worker() {
  const outfile = join(root, "chat.mjs");
  await build({ entryPoints: [join(chat, "src/index.ts")], outfile, bundle: true, format: "esm", external: ["cloudflare:*"], loader: { ".md": "text", ".yaml": "text" } });
  const common = { compatibilityDate: "2026-11-01", modules: true, modulesRoot: "/" };
  return new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", port: 0,
    workers: [
      {
        ...common, name: "chat", scriptPath: outfile,
        bindings: { APP_ORIGIN: origin, SPRITES_ORG: "bot-979", TIMEZONE: "UTC" },
        durableObjects: { DESK: { className: "Desk", useSQLite: true }, TERMINALS: { className: "Terminal", useSQLite: true } },
        serviceBindings: { GATEWAY: { name: "gateway", entrypoint: "GatewayRpc" } },
      },
      { ...common, name: "gateway", scriptPath: join(chat, "test/fakes/gateway.js") },
    ],
  }));
}

function box(endpoint) {
  const dir = join(root, "project");
  mkdirSync(dir);
  return start({
    sprite: bot, project: { name: bot, dir }, url: new URL("https://http--brew-site--default--bot-979.sprites.app"),
    desk: new URL("/v1/box/connect", endpoint), gateway: endpoint, tools: endpoint, telemetry: endpoint, botToken: "bot-brew",
    claude: fake("claude"), codex: fake("codex"), modelAuth: { kind: "subscription" },
    hold: { graceS: 120, processGraceS: 3600, doorbellPort: 0, stuckS: 1800 },
    spriteEnv: null, home: join(root, "box"), checkout: root, skit: [process.execPath, fake("skit")],
    land: { command: [process.execPath, fake("land")], runnerJson: join(root, "runner.json") },
  }, {
    HOME: root, PATH: process.env.PATH, FAKE_LATENCY: "1", CLAUDE_CODE_OAUTH_TOKEN: "test",
    FAKE_CLAUDE_STATE: root, FAKE_CLAUDE_LOG: join(root, "claude.log"),
    FAKE_CODEX_STATE: root, FAKE_CODEX_LOG: join(root, "codex.log"),
  });
}

function exchange(ws, frame, done) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("Timed out on " + frame.t)), 10000);
    function finish(error) {
      clearTimeout(timer);
      ws.off("message", handle);
      ws.off("close", closed);
      error ? reject(error) : resolve();
    }
    function closed() { finish(new Error("Disconnected on " + frame.t)); }
    function handle(data) {
      const reply = JSON.parse(data);
      if (reply.t === "refused") finish(new Error(reply.reason));
      else if (done(reply)) finish();
    }
    ws.on("message", handle);
    ws.on("close", closed);
    ws.send(JSON.stringify(frame));
  });
}

async function measure(ws, harness, tab, mode) {
  const clientId = crypto.randomUUID();
  const turn = "c:" + clientId;
  const text = mode === "mcp" ? "bucky:list" : mode === "tool" ? "tool" : "stream:2";
  const row = { harness, mode };
  const sent = performance.now();
  let reply;
  await exchange(ws, { t: "send", bot, tab, clientId, text }, (f) => {
    const elapsed = performance.now() - sent;
    if (f.t === "sent" && f.clientId === clientId) row.ack = elapsed;
    if (f.t === "event" && f.kind === "turn" && f.turn.id === turn && (f.turn.state === "accepted" || f.turn.state === "started")) row[f.turn.state] ??= elapsed;
    if (f.t === "delta" && f.turn === turn && f.text) row.firstText ??= elapsed;
    if (f.t === "step" && f.turn === turn && f.steps.some((s) => s.kind === "tool")) row.firstTool ??= elapsed;
    if (f.t === "event" && f.kind === "message" && f.message.role === "bot" && f.message.turn === turn) {
      row.complete = elapsed;
      reply = f.message;
      return true;
    }
    return false;
  });
  assert.equal(reply.outcome.kind, "done", reply.text);
  if (mode === "mcp") {
    row.mcp = Number(reply.text.match(/^list_settings ([0-9.]+)$/)?.[1]);
    assert.ok(row.mcp > 0, reply.text);
  }
  assert.ok(row.ack && row.accepted && row.started && (mode === "mcp" ? row.mcp : mode === "tool" ? row.firstTool : row.firstText), JSON.stringify(row));
  samples.push(row);
}

async function run(ws) {
  await once(ws, "open", { signal: AbortSignal.timeout(10000) });
  await exchange(ws, { t: "hello", since: null }, (f) =>
    (f.t === "snapshot" && f.bots.some((b) => b.id === bot && b.online)) ||
    (f.t === "event" && f.kind === "bot" && f.bot.id === bot && f.bot.online),
  );
  for (const harness of ["claude", "codex"]) {
    if (harness === "codex") await exchange(ws, { t: "harness", bot, harness }, (f) => f.kind === "bot" && f.bot.harness === harness);
    if (values.series) {
      const tab = crypto.randomUUID();
      await exchange(ws, { t: "tab", bot, tab, op: "open" }, (f) => f.kind === "tab" && f.tab.id === tab);
      await measure(ws, harness, tab, "cold");
      for (let i = 0; i < count; i++) await measure(ws, harness, tab, harness === "claude" ? "mcp" : "hot");
      continue;
    }
    for (let i = 0; i < count; i++) {
      for (const mode of ["cold", "focused"]) {
        const tab = crypto.randomUUID();
        await exchange(ws, { t: "tab", bot, tab, op: "open" }, (f) => f.kind === "tab" && f.tab.id === tab);
        if (mode === "focused") {
          ws.send(JSON.stringify({ t: "focus", bot, tab, composing: true }));
          await sleep(150);
        }
        await measure(ws, harness, tab, mode);
        if (mode === "focused") {
          await measure(ws, harness, tab, "hot");
          await measure(ws, harness, tab, "tool");
        }
        await exchange(ws, { t: "tab", bot, tab, op: "close" }, (f) => f.kind === "tab" && f.tab.id === tab && f.tab.closedAt != null);
      }
    }
  }
}

function summarize(rows) {
  const percentile = (field, quantile) => {
    const sorted = rows.map((r) => r[field]).filter(Number.isFinite).sort((a, b) => a - b);
    return sorted[Math.ceil(quantile * sorted.length) - 1]?.toFixed(1) ?? "-";
  };
  const pair = (field) => percentile(field, 0.50) + "/" + percentile(field, 0.95);
  return { samples: rows.length, ack: pair("ack"), accepted: pair("accepted"), started: pair("started"), firstText: pair("firstText"), firstTool: pair("firstTool"), mcp: pair("mcp"), complete: pair("complete") };
}

let mf, daemon, client;
try {
  mf = await worker();
  const base = await mf.ready;
  const { GATEWAY } = await mf.getBindings("chat");
  await GATEWAY.usePool({ wake: { kind: "waking", generation: 1 } });
  const endpoint = new URL(base);
  endpoint.protocol = "ws:";
  daemon = await box(endpoint);
  client = new WebSocket(new URL("/v1/client/connect", endpoint), { origin, headers: { cookie: "__Host-session=cs_phone" } });
  await run(client);
  if (values.output) writeFileSync(values.output, JSON.stringify({ node: process.version, simulated: true, series: !!values.series, samples }, null, 2) + "\n");
  console.log("Local WebSocket to Desk to box, simulated CLIs. Milliseconds p50/p95 from send.");
  console.table(Object.fromEntries(Object.entries(Object.groupBy(samples, (r) => r.harness + " " + r.mode)).map(([key, rows]) => [key, summarize(rows)])));
} finally {
  client?.terminate();
  await daemon?.stop();
  await mf?.dispose();
  rmSync(root, { recursive: true, force: true });
}
