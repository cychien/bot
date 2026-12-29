import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { Journal } from "../src/journal.ts";
import { Supervisor } from "../src/supervisor.ts";
import { claudeProjectDir } from "../src/harness/transcripts.ts";
import { GatewayAuth } from "../src/machineauth.ts";
import { applyBundle, syncPaths } from "../src/sync.ts";
import { bundle } from "../../chat/src/config.ts";

const accountId = randomUUID();
const claudeModel = "claude-sonnet-4-6";
const codexModel = "gpt-5.4";
const TAKE_A_STEP = "take a slow step";

function claudeStream(res, command) {
  const call = command && [
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_" + randomUUID(), name: "Bash", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command, description: "Take a step" }) } },
    { type: "content_block_stop", index: 1 },
  ];
  const events = [
    { type: "message_start", message: { id: "msg_" + randomUUID(), type: "message", role: "assistant", model: claudeModel, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Claude via SSE" } },
    { type: "content_block_stop", index: 0 },
    ...(call ?? []),
    { type: "message_delta", delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
  res.end();
}

function codexStream(ws, command) {
  const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Codex via WebSocket", annotations: [] }] };
  const call = command && { type: "function_call", id: "fc_" + randomUUID(), call_id: "call_" + randomUUID(), name: "exec_command", arguments: JSON.stringify({ cmd: command, yield_time_ms: 30_000 }), status: "completed" };
  const response = { id: "resp_1", object: "response", created_at: Math.floor(Date.now() / 1000), model: codexModel, status: "completed", output: call ? [item, call] : [item],
    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } };
  for (const event of [
    { type: "response.created", response: { ...response, output: [], status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    { type: "response.output_text.delta", delta: item.content[0].text, output_index: 0, content_index: 0, item_id: item.id },
    { type: "response.output_item.done", output_index: 0, item },
    ...(call ? [{ type: "response.output_item.added", output_index: 1, item: call }, { type: "response.output_item.done", output_index: 1, item: call }] : []),
    { type: "response.completed", response },
  ]) ws.send(JSON.stringify(event));
}

async function reply(config, env, auth, session, model) {
  const { resolve, reject, promise } = Promise.withResolvers();
  const timer = setTimeout(() => reject(new Error(session.harness + " did not finish")), 25_000);
  const journal = Journal.open(join(env.HOME, "journal.jsonl"));
  const supervisor = new Supervisor(config, journal, { emit(event) {
    if (event.t === "finished") resolve(event);
  } }, undefined, Date.now, env);
  supervisor.offer({ url: config.gateway.origin, secret: "test" });
  supervisor.useMachineAuth(session => auth.current(session));
  try {
    supervisor.turn({ t: "turn", session, turn: "c:" + randomUUID(), text: "今天永和氣溫", choice: { model, effort: null } });
    const event = await promise;
    assert.equal(event.outcome.kind, "done", JSON.stringify(event.outcome));
    assert.ok(journal.native(session.id, session.harness));
    return event.reply;
  } finally {
    clearTimeout(timer);
    await supervisor.shutdown();
    journal.compact();
    journal.close();
  }
}

function newHome(t) {
  const home = mkdtempSync(join(tmpdir(), "box-native-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function installed(auth, home) {
  return {
    config: auth.client({ project: { dir: home }, claude: "claude", codex: "codex", modelAuth: { kind: "gateway" }, hold: { stuckS: 1800 } }),
    env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
  };
}

/** A gateway that answers for both models, with nothing getting through to it while it is `away`. A message that asks for
 * a `step` gets that command run before its answer. */
async function standIn(t, step) {
  const models = { gateway: null, paths: new Set(), requests: new Map(), asked: [], liveSearch: false, away: false };
  const commandFor = (body, items) => {
    models.asked.push(body);
    const newest = items.findLastIndex(item => item.role === "user" && JSON.stringify(item).includes(TAKE_A_STEP));
    const taken = items.slice(newest).some(item => item.type === "function_call" || JSON.stringify(item).includes("tool_result"));
    return newest < 0 || taken ? undefined : step;
  };
  const server = createServer((req, res) => {
    if (models.away) return req.socket.destroy();
    const path = req.url.split("?")[0];
    models.paths.add(path);
    const json = value => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (path === "/v1/machine/auth") return json({
      leases: { expiresAt: Date.now() + 300_000, anthropic: "fake-claude", openai: "fake-openai", git: "fake-git", tools: "fake-tools", logs: "fake-logs" },
      claude: { env: { ANTHROPIC_API_KEY: "fake-key" } }, codex: { env: {}, config: {}, chatgpt: { accountId, planType: "plus" } }, git: {},
    });
    if (path === "/model/anthropic/v1/messages" && req.headers.authorization === "Bearer fake-claude") {
      let body = "";
      req.setEncoding("utf8").on("data", chunk => body += chunk).on("end", () => {
        const request = JSON.parse(body);
        if (!request.stream) return json({ id: "msg_" + randomUUID(), type: "message", role: "assistant", model: request.model, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
        models.requests.set("claude", body);
        claudeStream(res, commandFor(body, request.messages));
      });
      return;
    }
    if (path.endsWith("/wham/accounts/check")) return json({ accounts: [{ id: accountId, plan_type: "plus",
      workspace_backend_origin: "NO_CONSTRAINT", account_routing_override: "NO_CONSTRAINT", is_deactivated: false, structure: "personal" }],
      default_account_id: accountId, account_ordering: [accountId] });
    if (path.endsWith("/codex/models")) return json({ models: [] });
    res.writeHead(404).end();
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => models.away ? socket.destroy() : sockets.handleUpgrade(req, socket, head, ws => sockets.emit("connection", ws, req)));
  sockets.on("connection", (ws, req) => {
    if (req.headers.authorization !== "Bearer fake-openai" || !req.url.startsWith("/model/chatgpt/backend-api/codex/responses")) return ws.close();
    ws.on("message", body => {
      models.requests.set("codex", body.toString());
      const { tools, input } = JSON.parse(body);
      models.liveSearch ||= tools?.some(tool => tool.type === "web_search" && tool.external_web_access !== false);
      codexStream(ws, commandFor(body.toString(), input));
    });
  });
  models.leave = () => {
    models.away = true;
    for (const ws of sockets.clients) ws.terminate();
    server.closeAllConnections();
  };
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  models.gateway = new URL("http://127.0.0.1:" + server.address().port);
  t.after(() => {
    sockets.close();
    server.closeAllConnections();
    server.close();
  });
  return models;
}

async function signIn(t, { gateway }) {
  const auth = await GatewayAuth.start(gateway, "bk1.test", { tools: new URL("/mcp", gateway), telemetry: new URL("/logs", gateway) });
  t.after(() => auth.close());
  await auth.ready();
  return auth;
}

test("installed CLIs share Bucky identity and memory while keeping native search and streaming", async t => {
  const home = newHome(t);
  const prefix = randomUUID();
  const localOnly = randomUUID();
  const claudeMemory = join(claudeProjectDir(join(home, ".claude"), home), "memory");
  const codexMemory = join(home, ".codex", "memories");
  for (const dir of [claudeMemory, codexMemory]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(claudeMemory, "MEMORY.md"), localOnly);
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ autoMemoryEnabled: true }));
  writeFileSync(join(codexMemory, "memory_summary.md"), localOnly);
  writeFileSync(join(home, ".codex", "config.toml"), "[features]\nmemories = true\n");
  const data = bundle({ items: [] }, { scope: "brew", rev: 1, items: [
    { kind: "profile", key: "", body: { name: "小滿", job: "Write weekly reports." } },
    { kind: "memory", key: "prefix", body: { title: "Report prefix", text: prefix } },
  ] });
  applyBundle(syncPaths(home, join(home, ".agents", "box")), data);
  const models = await standIn(t);
  const { paths, requests } = models;
  const auth = await signIn(t, models);
  const { config, env } = installed(auth, home);
  const codex = { id: randomUUID(), fresh: true, harness: "codex" };
  const claude = { id: randomUUID(), fresh: true, harness: "claude" };
  assert.equal(await reply(config, env, auth, codex, codexModel), "Codex via WebSocket");
  assert.equal(models.liveSearch, true);
  assert(paths.has("/model/chatgpt/backend-api/ps/mcp"));
  assert.equal(await reply(config, env, auth, claude, claudeModel), "Claude via SSE");
  for (const harness of ["codex", "claude"]) {
    const request = requests.get(harness);
    assert.ok(request.includes("小滿"), harness + " missing the bot name");
    assert.ok(request.includes(prefix), harness + " missing the Bucky memory");
    assert.ok(!request.includes(localOnly), harness + " injected a local memory");
    assert.ok(request.includes("Only say you saved"), harness + " missing the confirmation rule");
  }
  const next = randomUUID();
  applyBundle(syncPaths(home, join(home, ".agents", "box")), bundle({ items: [] }, { scope: "brew", rev: 2, items: [
    { kind: "profile", key: "", body: { name: "小禾", job: "Write daily reports." } },
    { kind: "memory", key: "prefix", body: { title: "Report prefix", text: next } },
  ] }));
  for (const session of [codex, claude]) {
    for (const changed of [true, false]) {
      requests.delete(session.harness);
      await reply(config, env, auth, { ...session, fresh: false }, session === codex ? codexModel : claudeModel);
      const request = JSON.parse(requests.get(session.harness));
      const last = JSON.stringify((request.input ?? request.messages).at(-1));
      assert.ok(last.includes("今天永和氣溫"));
      for (const value of ["小禾", next, "Write daily reports."]) assert.equal(last.includes(value), changed, session.harness);
      for (const value of ["小滿", prefix, localOnly]) assert.ok(!last.includes(value));
    }
  }
});

test("a turn of either CLI waits out a network that is away for longer than one try of theirs, and says so meanwhile", async t => {
  const AWAY_MS = 18_000;
  await Promise.all([["codex", codexModel, "Codex via WebSocket"], ["claude", claudeModel, "Claude via SSE"]].map(async ([harness, model, said]) => {
    const models = await standIn(t);
    const auth = await signIn(t, models);
    const home = newHome(t);
    const { config, env } = installed(auth, home);
    const journal = Journal.open(join(home, "journal.jsonl"));
    const finished = [];
    const told = [];
    const supervisor = new Supervisor(config, journal, { emit: event => event.t === "finished" && finished.push(event), delta() {}, stalled: () => told.push(Object.values(supervisor.stalls())[0] ?? null) }, undefined, Date.now, env);
    supervisor.offer({ url: models.gateway.origin, secret: "test" });
    supervisor.useMachineAuth(session => auth.current(session));
    auth.watch = supervisor;
    const session = { id: randomUUID(), harness };
    const turn = async (fresh, limitMs) => {
      const nth = finished.length;
      const started = Date.now();
      supervisor.turn({ t: "turn", session: { ...session, fresh }, turn: "c:" + randomUUID(), text: "今天永和氣溫", choice: { model, effort: null } });
      while (finished.length === nth && Date.now() - started < limitMs) await new Promise(resolve => setTimeout(resolve, 50));
      assert.deepEqual([finished[nth]?.outcome, finished[nth]?.reply], [{ kind: "done" }, said], harness);
      return Date.now() - started;
    };
    try {
      await turn(true, 20_000);
      models.leave();
      setTimeout(() => models.away = false, AWAY_MS);
      const took = await turn(false, AWAY_MS + 30_000);
      t.diagnostic(`${harness}: ${took} ms with the network away for ${AWAY_MS}, told ${told}`);
      assert.ok(took >= AWAY_MS && took < AWAY_MS + 8_000, `${harness} took ${took} ms`);
      assert.deepEqual(told, ["unreachable", null], harness);
    } finally {
      await supervisor.shutdown();
      journal.close();
    }
  }));
});

test("either CLI reads what is sent now in the middle of a command, and never what a Stop left unread", async t => {
  await Promise.all([["codex", codexModel], ["claude", claudeModel]].map(async ([harness, model]) => {
    const home = newHome(t);
    const steps = join(home, "steps");
    writeFileSync(steps, "");
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }));
    const models = await standIn(t, `echo step >> '${steps}'; sleep 40`);
    const auth = await signIn(t, models);
    const { config, env } = installed(auth, home);
    const journal = Journal.open(join(home, "journal.jsonl"));
    const events = [];
    const supervisor = new Supervisor(config, journal, { emit: event => events.push(event), delta() {} }, undefined, Date.now, env);
    supervisor.offer({ url: models.gateway.origin, secret: "test" });
    supervisor.useMachineAuth(session => auth.current(session));
    const session = randomUUID();
    const choice = { model, effort: null };
    const send = (turn, text) => supervisor.turn({ t: "turn", session: { id: session, harness, fresh: events.length === 0 }, turn, text, choice });
    const offer = (turn, text, target) => supervisor.steer({ t: "steer", session, target, turn, text, choice }, text);
    const of = turn => events.filter(event => event.turn === turn && event.t !== "progress").map(event => event.t);
    const outcome = turn => events.find(event => event.t === "finished" && event.turn === turn)?.outcome.kind;
    const until = async (what, holds) => {
      const start = Date.now();
      while (!holds()) {
        assert.ok(Date.now() - start < 20_000, `${harness}: no ${what} in time\n${JSON.stringify(events)}`);
        await delay(50);
      }
      return Date.now() - start;
    };
    const taken = () => readFileSync(steps, "utf8").split("\n").length - 1;
    try {
      send("c:build", TAKE_A_STEP);
      await until("first step", () => taken() === 1);
      offer("c:english", "in English", "c:build");
      offer("c:shorter", "and shorter", "c:build");
      await delay(4_000);
      assert.deepEqual([of("c:english"), of("c:shorter")], [[], []], harness);
      supervisor.steerNow({ t: "steer-now", session, target: "c:build", turns: ["c:english", "c:shorter"] });
      const took = await until("reading", () => models.asked.some(body => body.includes("in English") && body.includes("and shorter")));
      t.diagnostic(`${harness}: read both messages ${took} ms after they were sent now`);
      assert.ok(took < 6_000, `${harness} took ${took} ms`);
      const answering = harness === "claude" ? "c:build" : "c:english";
      await until("answer", () => outcome(answering) !== undefined);
      assert.deepEqual([outcome("c:build"), outcome(answering)], harness === "claude" ? ["done", "done"] : ["stopped", "done"], harness);
      assert.deepEqual(of("c:shorter"), ["steered"], harness);

      send("c:again", TAKE_A_STEP);
      await until("second step", () => taken() === 2);
      offer("c:late", "never read this", "c:again");
      await delay(500);
      supervisor.stop(session);
      await until("stop", () => outcome("c:again") !== undefined);
      assert.equal(outcome("c:again"), "stopped", harness);
      send("c:next", "hello");
      await until("next turn", () => outcome("c:next") !== undefined);
      await delay(1_000);
      assert.equal(outcome("c:next"), "done", harness);
      assert.deepEqual(of("c:late"), [], harness);
      assert.ok(!models.asked.some(body => body.includes("never read this")), harness);
    } finally {
      await supervisor.shutdown();
      journal.close();
    }
  }));
});

test("either CLI reads a message in the same turn when a model and effort were picked in the middle of a command, and goes on with them", async t => {
  await Promise.all([["codex", codexModel, "gpt-5.5"], ["claude", claudeModel, "claude-opus-4-6"]].map(async ([harness, model, another]) => {
    const home = newHome(t);
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }));
    const models = await standIn(t, "sleep 3");
    const auth = await signIn(t, models);
    const { config, env } = installed(auth, home);
    const journal = Journal.open(join(home, "journal.jsonl"));
    const events = [];
    const supervisor = new Supervisor(config, journal, { emit: event => events.push(event), delta() {} }, undefined, Date.now, env);
    supervisor.offer({ url: models.gateway.origin, secret: "test" });
    supervisor.useMachineAuth(session => auth.current(session));
    const session = randomUUID();
    const until = async (what, holds) => {
      for (const start = Date.now(); !holds(); await delay(50)) assert.ok(Date.now() - start < 20_000, `${harness}: no ${what} in time\n${JSON.stringify(events)}`);
    };
    const ranOn = body => {
      const request = JSON.parse(body);
      return { model: request.model, effort: request.reasoning?.effort ?? request.output_config?.effort };
    };
    try {
      supervisor.turn({ t: "turn", session: { id: session, harness, fresh: true }, turn: "c:build", text: TAKE_A_STEP, choice: { model, effort: "high" } });
      await until("step", () => events.some(event => event.t === "progress" && event.steps.some(step => step.kind === "tool")));
      const choice = { model: another, effort: "low" };
      supervisor.choose(session, choice);
      supervisor.steer({ t: "steer", session, target: "c:build", turn: "c:english", text: "in English", choice }, "in English");
      await until("answer", () => events.some(event => event.t === "finished"));
      const [first] = models.asked.filter(body => body.includes(TAKE_A_STEP));
      const read = models.asked.find(body => body.includes("in English"));
      assert.deepEqual(ranOn(first), { model, effort: "high" }, harness);
      assert.deepEqual(ranOn(read), harness === "claude" ? choice : { model, effort: "high" }, harness);
      assert.deepEqual(events.filter(event => event.t === "steered" || event.t === "finished").map(event => [event.t, event.turn, event.outcome?.kind]),
        [["steered", "c:english", undefined], ["finished", "c:build", "done"]], harness);
      supervisor.turn({ t: "turn", session: { id: session, harness, fresh: false }, turn: "c:next", text: "and shorter", choice });
      await until("next answer", () => events.some(event => event.t === "finished" && event.turn === "c:next"));
      assert.deepEqual(ranOn(models.asked.findLast(body => body.includes("and shorter"))), choice, harness);
    } finally {
      await supervisor.shutdown();
      journal.close();
    }
  }));
});
