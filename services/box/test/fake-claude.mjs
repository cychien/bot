#!/usr/bin/env node
// A stand-in for `claude -p --input-format stream-json --output-format stream-json --replay-user-messages`, speaking
// the stream-json shapes a real Claude Code printed (exp-sprite/turn_timing.py). It keeps each session's transcript in
// FAKE_CLAUDE_STATE, so --resume works only for a session it started, and a lock file per session there stands for the
// owner's terminal holding it. Every start is logged to FAKE_CLAUDE_LOG with its argv and the credentials it saw.
//
// Messages: "slow:<ms>" waits before answering, "gone:<ms>" waits and then says its model does not answer, as a real
// claude 2.1.358 words it, "die" exits mid-turn, "limit" answers with the usage-limit error,
// "tool" uses a tool first, "bg:<ms>" and "bgsentinel:<ms>" start a background shell (a sentinel's, for the second) that
// runs <ms>, then start a turn of their own when it ends, with the task events a real claude 2.1.286 printed,
// "stream:<n>" streams its reply as n partial chunks 30 ms apart, "ask:<question>" asks the
// owner through the box's `chat` MCP server, "steps:<n>" runs n commands 100 ms apart and reads what the owner writes
// meanwhile between two of them (a slash command waits for the turn's end), "answer first" says a long answer before it
// works, "team" starts a subagent that talks and runs a command, "new work" calls a tool nobody has heard of, "model?"
// says the model and effort it runs with, "last words?" says what an interrupted turn had written, "deaf" never ends and
// ignores an interrupt; anything else is echoed.
// Control requests are answered as Claude Code does: `initialize` with its models, `set_model` and
// `apply_flag_settings` by switching what "model?" says, `interrupt` at once, by writing the cut-off message to the
// transcript (a killed process never does) and ending the turn with an error result.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const state = process.env.FAKE_CLAUDE_STATE;
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? null : args[i + 1];
};
const fresh = flag("--session-id");
const session = fresh ?? flag("--resume");
const transcript = join(state, `${session}.jsonl`);

appendFileSync(
  process.env.FAKE_CLAUDE_LOG,
  JSON.stringify({
    pid: process.pid,
    args,
    cwd: process.cwd(),
    env: Object.fromEntries(
      ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "NODE_EXTRA_CA_CERTS", "ANTHROPIC_MODEL", "CLAUDE_CODE_OAUTH_TOKEN", "BOT_TOKEN", "CLAUDE_CODE_ENABLE_TELEMETRY", "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"].map((k) => [k, process.env[k] ?? null]),
    ),
  }) + "\n",
);

// Pipes are asynchronous on macOS: exit only once the words are out.
const fail = (words) => process.stderr.write(words, () => process.exit(1));

const line = (message) => JSON.stringify({ ...message, session_id: session }) + "\n";
let running = null;
/** An interrupted turn says nothing more. */
let interrupted = false;
const out = (message) => interrupted || process.stdout.write(line(message));
const saved = () => (existsSync(transcript) ? readFileSync(transcript, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const prior = saved().filter((m) => m.text !== undefined).length;
let turns = 0;
let model = flag("--model") ?? "default";
let effort = flag("--effort") ?? "auto";
const MODELS = [
  { value: "default", resolvedModel: "claude-sonnet-5-5", displayName: "Default (recommended)", description: "Sonnet 5.5 · Efficient for routine tasks", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", description: "Opus 5.5 · Best for everyday, complex tasks", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "haiku", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku", description: "Haiku 4.5 · Fastest for quick answers" },
];
const totals = { cost: 0, input: 0, output: 0 };


function result(text, isError = false) {
  totals.cost += 0.0125;
  totals.input += 100;
  totals.output += 20;
  out({
    type: "result",
    subtype: isError ? "error_during_execution" : "success",
    is_error: isError,
    duration_ms: 42,
    result: text,
    total_cost_usd: totals.cost,
    usage: { input_tokens: totals.input, output_tokens: totals.output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  });
}

const init = () => out({ type: "system", subtype: "init", cwd: process.cwd(), tools: ["Bash"], model: "fake", slash_commands: ["compact", "doctor", "seo-data"], terminal_slash_commands: ["doctor"], skills: ["seo-data"] });

function serve() {
  init();
  let queue = Promise.resolve();
  createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.type === "control_response") return responded?.(message.response);
    if (message.type === "control_request" && message.request.subtype === "interrupt") return interrupt(message);
    inbox.push(message);
    queue = queue.then(() => {
      const next = inbox.shift();
      if (next && turns > 0 && next.type === "user") init();
      return next && answer(next);
    });
  });
  process.stdin.on("end", () => queue.then(() => process.exit(0)));
}

const inbox = [];
const typedOf = (message) => message.message.content.filter((b) => b.type === "text").map((b) => b.text).join(" ");
const replayOf = (message) => JSON.stringify({ type: "user", message: message.message, isReplay: true, session_id: session, ...(message.uuid ? { uuid: message.uuid } : {}) }) + "\n";
const say = (text) => out({ type: "assistant", message: { content: [{ type: "text", text }] } });
const open = new Set();
const use = (id, name, input, parent) => {
  const from = parent ? { parent_tool_use_id: parent } : {};
  open.add(id);
  out({ type: "assistant", ...from, message: { content: [{ type: "tool_use", id, name, input }] } });
  return () => {
    open.delete(id);
    out({ type: "user", ...from, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
  };
};

/** The message a turn already running reads between two tool calls. */
function readMidTurn() {
  const at = inbox.findIndex((m) => m.type === "user" && !typedOf(m).startsWith("/"));
  if (at === -1) return null;
  const [message] = inbox.splice(at, 1);
  process.stdout.write(replayOf(message));
  return typedOf(message);
}

function control({ request_id, request }) {
  if (request.subtype === "set_model") model = request.model ?? "default";
  if (request.subtype === "apply_flag_settings") effort = request.settings.effortLevel ?? "auto";
  const response = request.subtype === "initialize" ? { response: { commands: [], models: MODELS } } : {};
  process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id, ...response } }) + "\n");
}

function interrupt({ request_id, request }) {
  if (running === "deaf") return;
  const cancelled = request.cancel_queued ? inbox.splice(0).flatMap((m) => m.uuid ?? []) : [];
  process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id, response: { still_queued: [], cancelled } } }) + "\n");
  if (running === null) return;
  if (streamed) {
    say(streamed);
    appendFileSync(transcript, JSON.stringify({ said: streamed }) + "\n");
  }
  for (const id of open) out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: "The user doesn't want to proceed with this tool use." }] } });
  out({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
  result("", true);
  interrupted = true;
}

let responded;
/** What the running turn has written of the message it is on. */
let streamed = "";

async function answer(message) {
  if (message.type === "control_request") return control(message);
  running = typedOf(message);
  interrupted = false;
  streamed = "";
  await work(message);
  running = null;
}

async function work(message) {
  const blocks = message.message.content;
  const images = blocks.filter((b) => b.type === "image").map((b) => `[${b.source.media_type} ${Buffer.from(b.source.data, "base64").length} bytes]`);
  const typed = [...images, ...blocks.filter((b) => b.type === "text").map((b) => b.text)].join(" ");
  let text = typed === "model?" ? `${model}/${effort}` : typed === "last words?" ? (saved().findLast((m) => m.said)?.said ?? "none") : typed;
  appendFileSync(transcript, JSON.stringify({ text }) + "\n");
  turns += 1;
  const replay = replayOf(message);
  if (text === "die") return new Promise(() => process.stdout.write(replay, () => process.exit(137)));
  if (text === "compact now") {
    out({ type: "system", subtype: "status", status: "compacting", uuid: "c1" });
    out({ type: "system", subtype: "status", status: null, compact_result: "success", uuid: "c2" });
    process.stdout.write(replay);
    out({ type: "user", isReplay: true, uuid: "c3", message: { role: "user", content: "<local-command-stdout>Compacted </local-command-stdout>" } });
    return result("");
  }
  process.stdout.write(replay);
  if (text.startsWith("native interaction")) {
    const response = new Promise((resolve) => { responded = resolve; });
    out({ type: "control_request", request_id: "native-request", request: { subtype: "future_interaction", private: "do-not-publish-native-request" } });
    const info = await response;
    responded = undefined;
    if (info?.request_id !== "native-request" || info.subtype !== "error") return result("Expected the chat host to decline the request", true);
    if (text.endsWith("blocked")) return result("");
    if (text.endsWith("failed")) return result("Job cancelled upstream", true);
  }
  if (text === "wait-until-stopped" || text === "deaf") return new Promise(() => {});
  if (text.startsWith("slow:")) await new Promise((r) => setTimeout(r, Number(text.slice(5))));
  if (text.startsWith("gone:")) {
    await new Promise((r) => setTimeout(r, Number(text.slice(5))));
    const words = "API Error: 503 status code (no body)";
    out({ type: "assistant", error: "server_error", is_api_error_message: true, message: { model: "<synthetic>", content: [{ type: "text", text: words }] } });
    return result(words, true);
  }
  if (text === "limit") return result("You've hit your limit · resets 3pm (UTC)", true);
  if (text === "tool") {
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "git status\ngit log" } }] } });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "clean" }] } });
  }
  if (text.startsWith("steps:")) {
    for (let i = 1, last = Number(text.slice(6)); i <= last; i++) {
      const done = use(`s${i}`, "Bash", { command: `step ${i}` });
      await new Promise((r) => setTimeout(r, 100));
      done();
      const read = readMidTurn();
      if (read) text = read;
    }
  }
  if (text === "answer first") {
    say(process.env.FAKE_ANSWER);
    use("w1", "Write", { file_path: "notes.md", content: "x" })();
  }
  if (text === "team") {
    const done = use("a1", "Agent", { description: "check it" });
    out({ type: "stream_event", parent_tool_use_id: "a1", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "subagent words" } } });
    out({ type: "assistant", parent_tool_use_id: "a1", message: { content: [{ type: "text", text: "subagent words" }] } });
    use("a2", "Bash", { command: "npm test" }, "a1")();
    done();
  }
  if (text === "new work") use("n1", "Hologram", {})();
  if (text === "bucky:list") {
    const server = JSON.parse(flag("--mcp-config")).mcpServers.bucky;
    const authorization = server.headers.Authorization.replace("${BOX_CHAT_SECRET}", process.env.BOX_CHAT_SECRET ?? "");
    const started = performance.now();
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_settings", arguments: {} } };
    const res = await fetch(server.url, { method: "POST", headers: { "content-type": "application/json", authorization }, body: JSON.stringify(call) });
    const reply = await res.json();
    const items = JSON.parse(reply.result.content[0].text);
    if (!items.some((item) => item.kind === "profile")) throw new Error("Missing bot profile");
    result("list_settings " + (performance.now() - started));
    return;
  }
  if (text.startsWith("ask:")) {
    const chat = JSON.parse(flag("--mcp-config")).mcpServers.chat;
    const authorization = chat.headers.Authorization.replace("${BOX_CHAT_SECRET}", process.env.BOX_CHAT_SECRET ?? "");
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask_user", arguments: { question: text.slice(4), options: ["Yes", "No"], screen: false } } };
    const res = await fetch(chat.url, { method: "POST", headers: { "content-type": "application/json", authorization }, body: JSON.stringify(call) });
    const reply = await res.json();
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "mcp__chat__ask_user", input: call.params.arguments }] } });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: reply.result.content[0].text }] } });
  }
  if (text.startsWith("bg:") || text.startsWith("bgsentinel:")) {
    const command = text.startsWith("bg:") ? "npm test" : "python3 /a/sentinel/scripts/sentinel.py until -- gh pr checks 3";
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tb1", name: "Bash", input: { command, run_in_background: true } }] } });
    out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash", description: "the job" }] });
    out({ type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "tb1", description: "the job", is_backgrounded: true, task_type: "local_bash" });
    setTimeout(() => {
      process.stdout.write(
        [
          { type: "system", subtype: "background_tasks_changed", tasks: [] },
          { type: "system", subtype: "task_notification", task_id: "b1", status: "completed" },
          { type: "system", subtype: "init", cwd: process.cwd(), tools: [] },
          { type: "assistant", message: { content: [{ type: "text", text: "the job ended" }] } },
        ]
          .map(line)
          .join(""),
      );
      setTimeout(() => out({ type: "result", subtype: "success", is_error: false, result: "the job ended", origin: { kind: "task-notification" } }), 200);
    }, Number(text.split(":")[1]));
  }
  if (text.startsWith("stream:")) {
    out({ type: "stream_event", event: { type: "message_start", message: {} } });
    for (let i = 1; i <= Number(text.slice(7)); i++) {
      out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `${i} ` } } });
      streamed += `${i} `;
      await new Promise((r) => setTimeout(r, 30));
      if (interrupted) return;
    }
  }
  out({ type: "assistant", message: { content: [{ type: "text", text: `echo: ${text}` }] } });
  result(`echo: ${text} (turn ${turns} of this process, ${prior + turns} in session)`);
}

if (existsSync(join(state, `${session}.lock`))) fail(`Error: Session ${session} is already in use by another process.\n`);
else if (!fresh && !existsSync(transcript)) fail(`No conversation found with session ID: ${session}\n`);
else serve();
