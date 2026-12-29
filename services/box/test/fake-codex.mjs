#!/usr/bin/env node
// A stand-in for `codex app-server` over stdio JSON-RPC, speaking the shapes codex-cli 0.180.0 generates
// (`codex app-server generate-ts`). Threads live in FAKE_CODEX_STATE, so `thread/resume` works only for a thread it
// started, and a lock file per thread there stands for another writer (the owner's terminal). Every start is logged to
// FAKE_CODEX_LOG with its argv and the credentials it saw.
//
// Messages: "slow:<ms>" waits before answering, "die" exits mid-turn, "limit" fails the turn on the usage limit,
// "tool" runs a command first, "bg:<ms>" starts a command that outlives its turn by <ms>, "blocked" fails with an
// HTML 403, "steps:<n>" runs n commands 100 ms apart and reads what the owner writes meanwhile between two of them,
// "long:<ms>" runs one command, which an interrupt leaves running, "both:<ms>" that and a tool, "answer first" says a
// long answer before it works, "team" starts an agent that talks, runs a command and outlives the turn, "new work"
// reports an item nobody has heard of, "stream:<n>" streams n words 30 ms apart, "model?" says the model and effort of
// the turn, "last words?" says the last message put into the thread's history, "worktree:<args>" says what the box's
// open_worktree answers, "deaf" never ends and ignores an interrupt, "ask" and "ask-group" ask the owner, "keeps asking"
// does so in every turn from then on; anything else is echoed. Like the real one, it accepts a steer at once, says that
// it read it once it did, and an interrupt makes it forget the steers it had not read and the message it was writing.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { callChat } from "./fake-chat.mjs";

const state = process.env.FAKE_CODEX_STATE;
appendFileSync(
  process.env.FAKE_CODEX_LOG,
  JSON.stringify({ pid: process.pid, args: process.argv.slice(2), env: Object.fromEntries(["OPENAI_API_KEY", "CODEX_API_KEY", "BOT_TOKEN", "BUCKY_OPENAI_KEY"].map((k) => [k, process.env[k] ?? null])) }) + "\n",
);

const MODELS = [
  { id: "gpt-6.3-astra", model: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", description: "Most capable.", hidden: false, isDefault: true, defaultReasoningEffort: "low", supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"].map((reasoningEffort) => ({ reasoningEffort, description: "" })) },
  { id: "gpt-6.2-astra", model: "gpt-6.2-astra", displayName: "GPT-6.2-Astra", description: "Previous generation.", hidden: false, isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }] },
  { id: "hidden-model", model: "hidden-model", displayName: "Hidden", description: "", hidden: true, isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [] },
];

const write = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const notify = (method, params) => write({ method, params });
const answer = (id, result) => write({ id, result });
const refuse = (id, code, message) => write({ id, error: { code, message } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const item = (threadId, it, state = "completed") => notify(`item/${state}`, { threadId, turnId: "t", item: it });
/** A message as Codex streams it: its phase is known before its first word. */
const say = (threadId, text, phase) => {
  const id = randomUUID();
  item(threadId, { type: "agentMessage", id, text: "", phase }, "started");
  for (const part of text.match(/[^]{1,8}/g)) notify("item/agentMessage/delta", { threadId, turnId: "t", itemId: id, delta: part });
  item(threadId, { type: "agentMessage", id, text, phase });
};
const threadFile = (id) => join(state, `${id}.thread`);
const wordsFile = (id) => join(state, `${id}.words`);

let thread = null;
let current = null;
let turns = existsSync(threadFile("x")) ? 0 : 0;
let login = null;
let experimental = false;
let responded;
let stubborn = false;

/** A turn that was interrupted never goes on. */
const going = async (turnId) => current?.id === turnId || (await new Promise(() => {}));

function said(content, clientId) {
  const message = { type: "userMessage", id: randomUUID(), clientId: clientId ?? null, content };
  for (const state of ["started", "completed"]) item(thread, message, state);
}

/** What the turn reads between two of its steps: every steer that waits. */
function readSteers() {
  const read = current.steers.splice(0);
  for (const { content, clientId } of read) said(content, clientId);
  return read.map(({ content }) => wordsOf(content)).join(" ");
}

const TOLD = /^From Bucky: /;
const wordsOf = (content) => content.filter((i) => !TOLD.test(i.text)).map((i) => (i.type === "text" ? i.text : `[${i.type}]`)).join(" ");

async function run(turnId, content, clientId, model, effort) {
  let text = wordsOf(content);
  const goesOn = content.some((i) => TOLD.test(i.text));
  notify("turn/started", { threadId: thread, turn: { id: turnId, status: "inProgress", items: [], error: null } });
  said(content, clientId);
  if (text === "die") return process.stdout.write("", () => process.exit(137));
  if (text === "deaf") {
    current.deaf = true;
    return;
  }
  if (text === "last words?") text = existsSync(wordsFile(thread)) ? readFileSync(wordsFile(thread), "utf8") : "none";
  if (text.startsWith("slow:")) await sleep(Number(text.slice(5)));
  await going(turnId);
  if (text.startsWith("steps:")) {
    for (let i = 1, last = Number(text.slice(6)); i <= last; i++) {
      item(thread, { type: "commandExecution", id: `s${i}`, command: `step ${i}`, exitCode: null }, "started");
      await sleep(100);
      item(thread, { type: "commandExecution", id: `s${i}`, command: `step ${i}`, aggregatedOutput: "ok", exitCode: 0 });
      await going(turnId);
      text = readSteers() || text;
    }
  }
  if (text.startsWith("long:") || text.startsWith("both:")) {
    const build = { type: "commandExecution", id: "l1", command: "npm run build", exitCode: null };
    const tool = { type: "mcpToolCall", id: "l2", server: "slow", tool: "wait", status: "inProgress" };
    item(thread, build, "started");
    if (text.startsWith("both:")) item(thread, tool, "started");
    await sleep(Number(text.slice(5)));
    item(thread, { ...build, aggregatedOutput: "ok", exitCode: 0 });
    await going(turnId);
    if (text.startsWith("both:")) item(thread, { ...tool, status: "completed" });
  }
  text = readSteers() || text;
  const done = (status, error = null) => {
    current = null;
    notify("turn/completed", { threadId: thread, turn: { id: turnId, status, items: [], error, durationMs: 42 } });
  };
  if (text === "limit") return done("failed", { message: "You've hit your usage limit. Try again later.", codexErrorInfo: "usageLimitExceeded", additionalDetails: null });
  if (text === "workspace-401") {
    notify("error", { threadId: thread, turnId, willRetry: true, error: { message: "workspace routing discovery unauthorized (401)" } });
    return;
  }
  if (text === "blocked") {
    notify("error", { threadId: thread, turnId, willRetry: true, error: { message: "unexpected status 403 Forbidden: <html><head><title>Unable to load site</title></head></html>", codexErrorInfo: null, additionalDetails: null } });
    return;
  }
  if (text === "order json") {
    const payload = '{"status":"ok"}';
    item(thread, { type: "agentMessage", id: randomUUID(), text: "Checking." });
    item(thread, { type: "fileChange", id: "check", changes: [{ path: "order.json" }], status: "completed" });
    item(thread, { type: "agentMessage", id: randomUUID(), text: payload, phase: "final_answer" });
    return done("completed");
  }
  if (text === "seat map") {
    say(thread, process.env.FAKE_UPDATE, "commentary");
    item(thread, { type: "plan", id: randomUUID(), text: "1. Read the seat map. 2. Mark the aisle." });
    say(thread, process.env.FAKE_ANSWER, "partial_answer");
    item(thread, { type: "fileChange", id: "map", changes: [{ path: "seats.png" }], status: "completed" });
    item(thread, { type: "agentMessage", id: randomUUID(), text: "座位圖已附上。", phase: "final_answer" });
    return done("completed");
  }
  if (text === "answer first") {
    item(thread, { type: "agentMessage", id: randomUUID(), text: process.env.FAKE_ANSWER, phase: "partial_answer" });
    item(thread, { type: "fileChange", id: "w1", changes: [{ path: "notes.md" }], status: "completed" });
  }
  if (text === "team") {
    item(thread, { type: "subAgentActivity", id: "a1", kind: "started", agentThreadId: "helper", agentPath: "/root/check it" });
    notify("turn/started", { threadId: "helper", turn: { id: "helper-turn", status: "inProgress", items: [], error: null } });
    item("helper", { type: "agentMessage", id: "h1", text: "" }, "started");
    notify("item/agentMessage/delta", { threadId: "helper", turnId: "helper-turn", itemId: "h1", delta: "subagent words" });
    item("helper", { type: "commandExecution", id: "a2", command: "npm test", exitCode: null }, "started");
    item("helper", { type: "commandExecution", id: "a2", command: "npm test", aggregatedOutput: "ok", exitCode: 0 });
    setTimeout(() => {
      item("helper", { type: "agentMessage", id: "h1", text: "subagent words" });
      notify("turn/completed", { threadId: "helper", turn: { id: "helper-turn", status: "completed", items: [], error: null } });
    }, 300);
  }
  if (text === "compact now") for (const state of ["started", "completed"]) item(thread, { type: "contextCompaction", id: "c1" }, state);
  if (text === "new work") item(thread, { type: "hologramRender", id: "n1", status: "completed" });
  if (text.startsWith("stream:")) {
    item(thread, { type: "agentMessage", id: "stream", text: "" }, "started");
    for (let i = 1; i <= Number(text.slice(7)); i++) {
      notify("item/agentMessage/delta", { threadId: thread, turnId, itemId: "stream", delta: `${i} ` });
      await sleep(30);
      await going(turnId);
    }
  }
  if (text === "native tools") {
    notify("item/completed", { threadId: thread, turnId, item: { type: "webSearch", id: "search", query: "Python release notes" } });
    notify("item/completed", { threadId: thread, turnId, item: { type: "mcpToolCall", id: "failed", server: "bucky", tool: "execute", status: "failed" } });
  }
  if (text.startsWith("native interaction")) {
    const response = new Promise((resolve) => { responded = resolve; });
    write({ id: "native-request", method: "future/interaction", params: { turnId, private: "do-not-publish-native-request" } });
    const info = await response;
    responded = undefined;
    if (current?.id !== turnId) return;
    if (info.error?.code !== -32601) return done("failed", { message: "Expected the chat host to decline the request" });
    if (text.endsWith("blocked")) return done("completed");
    if (text.endsWith("failed")) return done("failed", { message: "Job cancelled upstream" });
  }
  if (text.startsWith("worktree:")) {
    const url = JSON.parse(process.argv.find((arg) => arg.startsWith("mcp_servers.chat.url=")).split("=").slice(1).join("="));
    text = await callChat({ url, authorization: `Bearer ${process.env.BOX_CHAT_SECRET}` }, "open_worktree", JSON.parse(text.slice(9)));
  }
  if (text === "tool" || text.startsWith("bg:")) {
    const id = text === "tool" ? "c1" : "c2";
    const command = text === "tool" ? "git status" : "npm test";
    notify("item/started", { threadId: thread, turnId, startedAtMs: Date.now(), item: { type: "commandExecution", id, command, cwd: process.cwd(), status: "inProgress", aggregatedOutput: null, exitCode: null } });
    const complete = () => notify("item/completed", { threadId: thread, turnId, completedAtMs: Date.now(), item: { type: "commandExecution", id, command, cwd: process.cwd(), status: "completed", aggregatedOutput: "clean", exitCode: 0 } });
    if (text === "tool") complete();
    else setTimeout(complete, Number(text.slice(3)));
  }
  if (text === "keeps asking") stubborn = true;
  if (text === "ask" || text === "ask-group" || stubborn) {
    const questions = [{ title: "Which timezone?", options: ["Taipei", "UTC"] }];
    if (text === "ask-group") questions.push({ title: "Which channel?", options: null });
    const message = questions.map((q) => [q.title, ...(q.options ?? []).map((o) => "- " + o)].join("\n")).join("\n\n");
    const item = { type: "agentMessage", id: randomUUID(), text: message, phase: "commentary", delivery: "async", questions };
    notify("item/completed", { threadId: thread, turnId, item });
    notify("item/completed", { threadId: thread, turnId, item });
    if (text === "ask-group") return done("completed");
  }
  turns += 1;
  const reply = text === "model?" ? `model ${model ?? "default"} effort ${effort ?? "default"}` : `echo: ${text}${goesOn ? " and goes on" : ""} (turn ${turns} of this process)`;
  const id = randomUUID();
  notify("item/started", { threadId: thread, turnId, startedAtMs: Date.now(), item: { type: "agentMessage", id, text: "" } });
  for (const part of reply.match(/.{1,8}/g)) notify("item/agentMessage/delta", { threadId: thread, turnId, itemId: id, delta: part });
  notify("item/completed", { threadId: thread, turnId, completedAtMs: Date.now(), item: { type: "agentMessage", id, text: reply } });
  const usage = { totalTokens: 120, inputTokens: 100, cachedInputTokens: 10, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 5 };
  notify("thread/tokenUsage/updated", { threadId: thread, turnId, tokenUsage: { total: usage, last: usage, modelContextWindow: null } });
  done("completed");
}

async function handle(m) {
  if (m.id === undefined) return;
  if (m.id === "native-request" && m.method === undefined) return responded?.(m);
  const p = m.params ?? {};
  switch (m.method) {
    case "initialize":
      experimental = p.capabilities?.experimentalApi === true;
      return answer(m.id, { userAgent: "fake-codex/0.178.0" });
    case "model/list":
      if (process.env.FAKE_CODEX_CATALOG_MS) await sleep(Number(process.env.FAKE_CODEX_CATALOG_MS));
      return answer(m.id, p.cursor === "second" ? { data: MODELS.slice(1), nextCursor: null } : { data: MODELS.slice(0, 1), nextCursor: "second" });
    case "account/login/start":
      if (p.type === "chatgptAuthTokens" && !experimental) return refuse(m.id, -32600, "account/login/start.chatgptAuthTokens requires experimentalApi capability");
      login = p;
      appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ pid: process.pid, login: p }) + "\n");
      return answer(m.id, { type: p.type });
    case "thread/start":
      if (process.env.FAKE_CODEX_START_MS) await sleep(Number(process.env.FAKE_CODEX_START_MS));
      thread = `0199${randomUUID().slice(4)}`;
      answer(m.id, { thread: { id: thread }, model: p.model ?? "gpt-6.3-astra", cwd: p.cwd });
      return notify("thread/started", { thread: { id: thread } });
    case "thread/resume":
      if (existsSync(join(state, `${p.threadId}.lock`))) return refuse(m.id, -32600, `thread ${p.threadId} already has an active writer`);
      if (!existsSync(threadFile(p.threadId))) return refuse(m.id, -32600, `no rollout found for thread id ${p.threadId}`);
      thread = p.threadId;
      turns = readFileSync(threadFile(thread), "utf8").length;
      return answer(m.id, { thread: { id: thread }, model: p.model ?? "gpt-6.3-astra", cwd: p.cwd });
    case "turn/start": {
      const id = `t-${randomUUID()}`;
      current = { id, steers: [] };
      // The answer to turn/start and the end of the turn arrive in one read, as they can from a fast turn.
      const together = wordsOf(p.input) === "ask-group";
      if (together) process.stdout.cork();
      answer(m.id, { turn: { id, status: "inProgress", items: [], error: null } });
      writeFileSync(threadFile(thread), "x".repeat(turns + 1));
      await run(id, p.input, p.clientUserMessageId, p.model, p.effort);
      if (together) process.stdout.uncork();
      return;
    }
    case "turn/steer": {
      if (!current || p.threadId !== thread || p.expectedTurnId !== current.id) return refuse(m.id, -32600, "turn mismatch");
      if (wordsOf(p.input) === "reject") return refuse(m.id, -32600, "not steerable");
      current.steers.push({ content: p.input, clientId: p.clientUserMessageId });
      return answer(m.id, { turnId: current.id });
    }
    case "thread/inject_items":
      if (p.threadId !== thread) return refuse(m.id, -32600, `no thread ${p.threadId}`);
      for (const it of p.items) if (it.type === "message" && it.role === "assistant") writeFileSync(wordsFile(thread), it.content.map((c) => c.text).join(""));
      return answer(m.id, {});
    case "turn/interrupt":
      if (current?.deaf) return;
      answer(m.id, {});
      if (current?.id === p.turnId) {
        current = null;
        notify("turn/completed", { threadId: thread, turn: { id: p.turnId, status: "interrupted", items: [], error: null } });
      }
      return;
    default:
      return refuse(m.id, -32601, `unknown method ${m.method}`);
  }
}

createInterface({ input: process.stdin }).on("line", (line) => void handle(JSON.parse(line)));
process.stdin.on("end", () => process.exit(0));
void login;
