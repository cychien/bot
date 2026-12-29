#!/usr/bin/env node
// A stand-in for `claude -p --input-format stream-json --output-format stream-json --replay-user-messages`, speaking
// the stream-json shapes a real Claude Code printed (exp-sprite/turn_timing.py). It keeps each session's transcript in
// FAKE_CLAUDE_STATE, so --resume works only for a session it started, and a lock file per session there stands for the
// owner's terminal holding it. Every start is logged to FAKE_CLAUDE_LOG with its argv and the credentials it saw.
//
// Messages: "slow:<ms>" waits before answering, "gone:<ms>" waits and then says its model does not answer, as a real
// claude 2.1.358 words it, "die" exits mid-turn, "limit" answers with the usage-limit error,
// "tool" uses a tool first, "bg:<ms>" and "bgsentinel:<ms>" start a background shell (a sentinel's, for the second) that
// runs <ms>, then start a turn of their own when it ends, with the task events a real claude 2.1.286 printed, and so does
// "bgsteps:<ms>:<turn ms>", whose own turn runs 4 commands,
// "stream:<n>" streams its reply as n partial chunks 30 ms apart, "ask:<question>" asks the
// owner through the box's `chat` MCP server, "worktree:<args>" says what its open_worktree answers,
// "stepsask:<n>:<question>" asks after the commands of "steps:<n>" and "bgask:<ms>:<question>" in the turn a background
// job starts, "steps:<n>" runs n commands 100 ms apart and reads what the owner writes
// meanwhile between two of them (a slash command waits for the turn's end), "long:<ms>" runs one command that can go on in
// the background, "young:<ms>" one that can only after its first 400 ms, "both:<ms>" that of "long" and a tool that cannot, "answer first" says a long answer before it
// works, "team" starts a subagent that talks and runs a command, "new work" calls a tool nobody has heard of, "model?"
// says the model and effort it runs with, "last words?" says what an interrupted turn had written, "deaf" never ends and
// ignores an interrupt; anything else is echoed.
// Control requests are answered as Claude Code 2.1.358 does: `initialize` with its models, `set_model` and
// `apply_flag_settings` by switching what "model?" says (the model "flaky" fails the first time), `interrupt` at once, by writing the cut-off message to the
// transcript (a killed process never does) and ending the turn with an error result, and `background_tasks` by moving the
// running command to the background. What is unread as a turn ends, or is cut, is the next turn, together.
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { callChat } from "./fake-chat.mjs";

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
/** The turn that writes: an interrupted one says nothing more. */
const writer = new AsyncLocalStorage();
const out = (message) => writer.getStore()?.interrupted || process.stdout.write(line(message));
/** Time in a turn, which an interrupted one never gets to the end of. */
const pass = async (ms) => {
  await new Promise((r) => setTimeout(r, ms));
  if (writer.getStore()?.interrupted) await new Promise(() => {});
};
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
  createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.type === "control_response") return responded?.(message.response);
    if (message.type === "control_request" && message.request.subtype === "interrupt") return interrupt(message);
    if (message.type === "control_request" && message.request.subtype === "background_tasks") return background(message);
    if (message.type === "control_request" && message.request.subtype !== "initialize") return control(message);
    inbox.push(message);
    if (message.type === "user") lifecycle(message, "queued");
    then(() => {
      const next = inbox.shift();
      if (next?.type !== "user") return next && control(next);
      const together = [next];
      while (plain(next) && inbox[0]?.type === "user" && plain(inbox[0])) together.push(inbox.shift());
      return answer(together);
    });
  });
  process.stdin.on("end", () => queue.then(() => process.exit(0)));
}

let queue = Promise.resolve();
const then = (next) => (queue = queue.then(next));

const inbox = [];
const TOLD = /^From Bucky: /;
/** Its turn was cut for a message, and it was told to go on with its work. */
let goesOn = false;
const typedOf = (message) => message.message.content.filter((b) => b.type === "text" && !TOLD.test(b.text) && !(process.env.FAKE_LATENCY && b.text?.endsWith("</other-chats>"))).map((b) => b.text).join(" ");
const isTold = (message) => message.message.content.some((b) => b.type === "text" && TOLD.test(b.text));
const plain = (message) => !typedOf(message).startsWith("/");
const replayOf = (message) => JSON.stringify({ type: "user", message: message.message, isReplay: true, session_id: session, ...(message.uuid ? { uuid: message.uuid } : {}) }) + "\n";
const lifecycle = (message, state) => message.uuid && process.stdout.write(line({ type: "command_lifecycle", command_uuid: message.uuid, state }));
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

/** What a turn already running reads between two tool calls: every message that waits. */
function readMidTurn() {
  const read = inbox.filter((m) => m.type === "user" && plain(m));
  for (const message of read) inbox.splice(inbox.indexOf(message), 1);
  for (const message of read) process.stdout.write(replayOf(message));
  for (const message of read) lifecycle(message, "started");
  return read.map(typedOf).join(" ");
}

async function steps(count, text) {
  for (let i = 1; i <= count; i++) {
    const done = use(`s${i}`, "Bash", { command: `step ${i}` });
    await pass(100);
    done();
    text = readMidTurn() || text;
  }
  return text;
}

const respond = (request_id, response) => process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id, ...response } }) + "\n");

let refused = false;

function control({ request_id, request }) {
  if (request.subtype === "set_model" && request.model === "flaky" && !refused) {
    refused = true;
    return process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id, error: "Unable to validate model", error_code: "check_failed", model } }) + "\n");
  }
  if (request.subtype === "set_model") model = request.model ?? "default";
  if (request.subtype === "apply_flag_settings") effort = request.settings.effortLevel ?? "auto";
  respond(request_id, request.subtype === "initialize" ? { response: { commands: [], models: MODELS } } : {});
}

/** Moves the running command to the background, once one runs that can. */
let toBackground = null;

function background({ request_id }) {
  if (running === "deaf") return;
  toBackground?.();
  respond(request_id, {});
}

function interrupt({ request_id, request }) {
  if (running === "deaf") return;
  const unread = inbox.flatMap((m) => m.uuid ?? []);
  if (request.send_now && !unread.length) return respond(request_id, { response: { still_queued: [], send_now: "nothing_waiting" } });
  if (request.cancel_queued) inbox.length = 0;
  respond(request_id, { response: request.cancel_queued ? { still_queued: [], cancelled: unread } : { still_queued: unread, send_now: "stopped" } });
  if (running === null) return;
  if (streamed) {
    say(streamed);
    appendFileSync(transcript, JSON.stringify({ said: streamed }) + "\n");
  }
  for (const id of open) out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: "The user doesn't want to proceed with this tool use." }] } });
  open.clear();
  out({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
  result("", true);
  cut();
}

let responded;
/** What the running turn has written of the message it is on. */
let streamed = "";

/** Ends the running turn where it is. */
let cut;

async function run(text, work) {
  const turn = { interrupted: false };
  const ended = new Promise((resolve) => {
    cut = () => resolve((turn.interrupted = true));
  });
  running = text;
  streamed = "";
  await writer.run(turn, () => Promise.race([work(), ended]));
  running = null;
  toBackground = null;
}

function answer(messages) {
  // On disk before it says so: a turn killed as soon as it started can be resumed.
  appendFileSync(transcript, JSON.stringify({ text: messages.map(typedOf).join(" ") }) + "\n");
  for (const message of messages) lifecycle(message, "started");
  if (turns > 0) init();
  for (const message of messages.slice(1)) process.stdout.write(replayOf(message));
  const together = { ...messages[0], message: { role: "user", content: messages.flatMap((m) => m.message.content) } };
  return run(typedOf(together), () => work(together));
}

/** A turn Claude Code starts itself, as the task `id` ends. */
function ownTurn(id, work) {
  then(() => run("", async () => {
    out({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    out({ type: "system", subtype: "task_notification", task_id: id, status: "completed" });
    init();
    const words = await work();
    say(words);
    out({ type: "result", subtype: "success", is_error: false, result: words, origin: { kind: "task-notification" } });
  }));
}

async function work(message) {
  const blocks = message.message.content;
  const images = blocks.filter((b) => b.type === "image").map((b) => `[${b.source.media_type} ${Buffer.from(b.source.data, "base64").length} bytes]`);
  goesOn = isTold(message);
  const typed = [...images, typedOf(message)].filter(Boolean).join(" ");
  let text = typed === "model?" ? `${model}/${effort}` : typed === "last words?" ? (saved().findLast((m) => m.said)?.said ?? "none") : typed;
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
  if (text.startsWith("slow:")) await pass(Number(text.slice(5)));
  if (text.startsWith("gone:")) {
    await pass(Number(text.slice(5)));
    const words = "API Error: 503 status code (no body)";
    out({ type: "assistant", error: "server_error", is_api_error_message: true, message: { model: "<synthetic>", content: [{ type: "text", text: words }] } });
    return result(words, true);
  }
  if (text === "limit") return result("You've hit your limit · resets 3pm (UTC)", true);
  if (text === "tool") {
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "git status\ngit log" } }] } });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "clean" }] } });
  }
  if (text.startsWith("steps:")) text = await steps(Number(text.slice(6)), text);
  if (text.startsWith("long:") || text.startsWith("young:") || text.startsWith("both:")) {
    const ms = Number(text.split(":")[1]);
    const ended = new Promise((r) => setTimeout(r, ms));
    const young = text.startsWith("young:");
    const done = use("l1", "Bash", { command: "npm run build" });
    const other = text.startsWith("both:") && use("l2", "mcp__slow__wait", {});
    const moved = new Promise((resolve) => {
      const move = () => {
        toBackground = null;
        out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "l1", task_type: "local_bash", description: "the build" }] });
        void ended.then(() => ownTurn("l1", async () => "the build ended"));
        resolve(pass(50));
      };
      if (!young) toBackground = move;
      else setTimeout(() => {
        toBackground = move;
        out({ type: "system", subtype: "task_started", task_id: "l1", tool_use_id: "l1", task_type: "local_bash", description: "the build" });
      }, 400);
    });
    await Promise.race([pass(ms), moved]);
    toBackground = null;
    done();
    if (other) await pass(ms).then(other);
    text = readMidTurn() || text;
  }
  if (text === "order json") {
    const payload = '{"status":"ok"}';
    say("Checking.");
    use("check", "Read", { file_path: "order.json" })();
    say(payload);
    result(payload);
    return;
  }
  if (text === "seat map") {
    out({ type: "assistant", message: { id: "lookup", content: [{ type: "text", text: process.env.FAKE_UPDATE }] } });
    out({ type: "assistant", message: { id: "lookup", content: [{ type: "tool_use", id: "r", name: "Read", input: { file_path: "seats.json" } }] } });
    say(process.env.FAKE_ANSWER);
    use("map", "Write", { file_path: "seats.png" })();
    say("座位圖已附上。");
    result("座位圖已附上。");
    return;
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
  async function useChat(name, input) {
    const { url, headers } = JSON.parse(flag("--mcp-config")).mcpServers.chat;
    const authorization = headers.Authorization.replace("${BOX_CHAT_SECRET}", process.env.BOX_CHAT_SECRET ?? "");
    const content = await callChat({ url, authorization }, name, input);
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: `mcp__chat__${name}`, input }] } });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content }] } });
    return content;
  }
  const ask = (question) => useChat("ask_user", { question, options: ["Yes", "No"], screen: false });
  if (text.startsWith("worktree:")) return result(await useChat("open_worktree", JSON.parse(text.slice(9))));
  if (text.startsWith("ask:")) await ask(text.slice(4));
  if (text.startsWith("stepsask:")) {
    const [, n, question] = text.split(":");
    text = await steps(Number(n), text);
    await ask(question);
  }
  if (text.startsWith("bgask:")) {
    const [, ms, question] = text.split(":");
    out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash", description: "the job" }] });
    setTimeout(() => ownTurn("b1", async () => ask(question).then(() => "the job ended")), Number(ms));
  }
  if (text.startsWith("bgsteps:")) {
    out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash", description: "the job" }] });
    const [, ms, turnMs] = text.split(":").map(Number);
    setTimeout(() => ownTurn("b1", async () => `echo: ${await steps(4, "the job ended")}`), ms);
    await pass(turnMs);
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
      await pass(30);
    }
  }
  if (text === "model?") return result(`${model}/${effort}`);
  if (goesOn) text += " and goes on";
  out({ type: "assistant", message: { content: [{ type: "text", text: `echo: ${text}` }] } });
  result(`echo: ${text} (turn ${turns} of this process, ${prior + turns} in session)`);
}

if (existsSync(join(state, `${session}.lock`))) fail(`Error: Session ${session} is already in use by another process.\n`);
else if (!fresh && !existsSync(transcript)) fail(`No conversation found with session ID: ${session}\n`);
else serve();
