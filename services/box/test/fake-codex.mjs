#!/usr/bin/env node
// A stand-in for `codex app-server` over stdio JSON-RPC, speaking the shapes codex-cli 0.178.0 generates
// (`codex app-server generate-ts`). Threads live in FAKE_CODEX_STATE, so `thread/resume` works only for a thread it
// started, and a lock file per thread there stands for another writer (the owner's terminal). Every start is logged to
// FAKE_CODEX_LOG with its argv and the credentials it saw.
//
// Messages: "slow:<ms>" waits before answering, "die" exits mid-turn, "limit" fails the turn on the usage limit,
// "tool" runs a command first, "bg:<ms>" starts a command that outlives its turn by <ms>, "blocked" fails with an
// HTML 403, "model?" says the model and effort of the turn; anything else is echoed.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";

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
const threadFile = (id) => join(state, `${id}.thread`);

let thread = null;
let current = null;
let turns = existsSync(threadFile("x")) ? 0 : 0;
let login = null;
let experimental = false;
let responded;

async function run(turnId, text, model, effort) {
  notify("turn/started", { threadId: thread, turn: { id: turnId, status: "inProgress", items: [], error: null } });
  if (text === "die") return process.stdout.write("", () => process.exit(137));
  if (text.startsWith("slow:")) await sleep(Number(text.slice(5)));
  if (current?.id !== turnId) return;
  if (current.steers.length) text = current.steers.join(" ");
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
  if (text === "tool" || text.startsWith("bg:")) {
    const id = text === "tool" ? "c1" : "c2";
    const command = text === "tool" ? "git status" : "npm test";
    notify("item/started", { threadId: thread, turnId, startedAtMs: Date.now(), item: { type: "commandExecution", id, command, cwd: process.cwd(), status: "inProgress", aggregatedOutput: null, exitCode: null } });
    const complete = () => notify("item/completed", { threadId: thread, turnId, completedAtMs: Date.now(), item: { type: "commandExecution", id, command, cwd: process.cwd(), status: "completed", aggregatedOutput: "clean", exitCode: 0 } });
    if (text === "tool") complete();
    else setTimeout(complete, Number(text.slice(3)));
  }
  if (text === "ask" || text === "ask-group") {
    const questions = [{ title: "Which timezone?", options: ["Taipei", "UTC"] }];
    if (text === "ask-group") questions.push({ title: "Which channel?", options: null });
    const message = questions.map((q) => [q.title, ...(q.options ?? []).map((o) => "- " + o)].join("\n")).join("\n\n");
    const item = { type: "agentMessage", id: randomUUID(), text: message, phase: "commentary", delivery: "async", questions };
    notify("item/completed", { threadId: thread, turnId, item });
    notify("item/completed", { threadId: thread, turnId, item });
    if (text === "ask-group") return done("completed");
  }
  turns += 1;
  const reply = text === "model?" ? `model ${model ?? "default"} effort ${effort ?? "default"}` : `echo: ${text} (turn ${turns} of this process)`;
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
      answer(m.id, { turn: { id, status: "inProgress", items: [], error: null } });
      const text = p.input.map((i) => (i.type === "text" ? i.text : `[${i.type}]`)).join(" ");
      writeFileSync(threadFile(thread), "x".repeat(turns + 1));
      return run(id, text, p.model, p.effort);
    }
    case "turn/steer": {
      if (!current || p.threadId !== thread || p.expectedTurnId !== current.id) return refuse(m.id, -32600, "turn mismatch");
      const text = p.input.map(i => i.type === "text" ? i.text : `[${i.type}]`).join(" ");
      if (text === "reject") return refuse(m.id, -32600, "not steerable");
      current.steers.push(text);
      return answer(m.id, { turnId: current.id });
    }
    case "turn/interrupt":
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
