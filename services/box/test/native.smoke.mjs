import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { ClaudeHarness } from "../src/harness/claude.ts";
import { CodexHarness } from "../src/harness/codex.ts";
import { GatewayAuth } from "../src/machineauth.ts";

const accountId = randomUUID();
const claudeModel = "claude-sonnet-4-6";
const codexModel = "gpt-5.4";

function claudeStream(res) {
  const events = [
    { type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: claudeModel, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Claude via SSE" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
  res.end();
}

function codexStream(ws) {
  const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Codex via WebSocket", annotations: [] }] };
  const response = { id: "resp_1", object: "response", created_at: Math.floor(Date.now() / 1000), model: codexModel, status: "completed", output: [item],
    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } };
  for (const event of [
    { type: "response.created", response: { ...response, output: [], status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    { type: "response.output_text.delta", delta: item.content[0].text, output_index: 0, content_index: 0, item_id: item.id },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ]) ws.send(JSON.stringify(event));
}

async function reply(harness, machine, model) {
  const { resolve, reject, promise } = Promise.withResolvers();
  const timer = setTimeout(() => reject(new Error(harness.id + " did not finish")), 25_000);
  const spec = { session: { id: randomUUID(), fresh: true, harness: harness.id }, resume: false, native: null, choice: { model, effort: null }, owner: null, machine };
  const session = harness.open(spec, event => {
    if (event.t === "finished") resolve(event);
    if (event.t === "exited") reject(new Error(harness.id + " exited early"));
  });
  try {
    session.send({ turn: "one", content: "今天永和氣溫", choice: null });
    const event = await promise;
    assert.equal(event.outcome.kind, "done", JSON.stringify(event.outcome));
    return event.reply;
  } finally {
    clearTimeout(timer);
    await session.close("now");
  }
}

test("installed CLIs use Box routing, native search and streaming with a synthetic provider", async t => {
  const home = mkdtempSync(join(tmpdir(), "box-native-"));
  const paths = new Set();
  let liveSearch = false;
  const server = createServer((req, res) => {
    const path = req.url.split("?")[0];
    paths.add(path);
    const json = value => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (path === "/v1/machine/auth") return json({
      leases: { expiresAt: Date.now() + 300_000, anthropic: "fake-claude", openai: "fake-openai", git: "fake-git", tools: "fake-tools", logs: "fake-logs" },
      claude: { env: { ANTHROPIC_API_KEY: "fake-key" } }, codex: { env: {}, config: {}, chatgpt: { accountId, planType: "plus" } }, git: {},
    });
    if (path === "/model/anthropic/v1/messages" && req.headers.authorization === "Bearer fake-claude") return claudeStream(res);
    if (path.endsWith("/wham/accounts/check")) return json({ accounts: [{ id: accountId, plan_type: "plus",
      workspace_backend_origin: "NO_CONSTRAINT", account_routing_override: "NO_CONSTRAINT", is_deactivated: false, structure: "personal" }],
      default_account_id: accountId, account_ordering: [accountId] });
    if (path.endsWith("/codex/models")) return json({ models: [] });
    res.writeHead(404).end();
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (ws, req) => {
    if (req.headers.authorization !== "Bearer fake-openai" || !req.url.startsWith("/model/chatgpt/backend-api/codex/responses")) return ws.close();
    ws.on("message", body => {
      const { tools } = JSON.parse(body);
      liveSearch ||= tools?.some(tool => tool.type === "web_search" && tool.external_web_access !== false);
      codexStream(ws);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const gateway = new URL("http://127.0.0.1:" + server.address().port);
  const auth = await GatewayAuth.start(gateway, "bk1.test", { tools: new URL("/mcp", gateway), telemetry: new URL("/logs", gateway) });
  t.after(() => {
    auth.close();
    sockets.close();
    server.closeAllConnections();
    server.close();
    rmSync(home, { recursive: true, force: true });
  });
  await auth.ready();
  const config = auth.client({ project: { dir: home }, claude: "claude", codex: "codex", modelAuth: { kind: "gateway" } });
  const env = { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  const codex = new CodexHarness(config, undefined, Date.now, env);
  const claude = new ClaudeHarness(config, undefined, Date.now, env);
  assert.equal(await reply(codex, auth.current(), codexModel), "Codex via WebSocket");
  assert.equal(liveSearch, true);
  assert(paths.has("/model/chatgpt/backend-api/ps/mcp"));
  assert.equal(await reply(claude, auth.current(), claudeModel), "Claude via SSE");
});
