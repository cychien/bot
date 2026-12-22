import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";

const [bot, ...targets] = process.argv.slice(2);
if (!bot || !/^[a-z0-9-]+$/.test(bot) || targets.length !== 2 || targets.some(t => !/^[a-z0-9-]+=[^=]+$/.test(t))) {
  throw new Error("Use a local dev test bot and two harness=model pairs. This runs eight real model turns.");
}
const [a, b] = targets.map(target => {
  const [harness, model] = target.split("=");
  return { harness, model, effort: process.env.BUCKY_EVAL_EFFORT || null };
});
const output = await mkdtemp(join(tmpdir(), "bucky-handoff-"));
const origin = "http://127.0.0.1:5173";
const login = await fetch(origin + "/__dev/signin", { redirect: "manual" });
const cookie = login.headers.get("set-cookie")?.split(";")[0];
if (!cookie) throw new Error("Start the local Bucky dev stack first.");
const headers = { cookie, origin };
const socket = new WebSocket("ws://127.0.0.1:5173/v1/client/connect?hello=info", { headers, handshakeTimeout: 10_000 });
const tabs = new Map();
const refused = new Map();
socket.on("message", data => {
  const frame = JSON.parse(data);
  if (frame.t === "snapshot") for (const tab of frame.tabs) tabs.set(tab.id, tab);
  if (frame.t === "event" && frame.kind === "tab") tabs.set(frame.tab.id, frame.tab);
  if (frame.t === "refused") refused.set(frame.clientId, frame.reason);
});
const send = frame => socket.send(JSON.stringify(frame));

async function waitFor(check, timeout = 10_000, interval = 100) {
  const deadline = Date.now() + timeout;
  do {
    if (socket.readyState !== WebSocket.OPEN) throw new Error("Chat connection closed");
    const answer = await check();
    if (answer) return answer;
    await sleep(interval);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for Bucky");
}

async function request(path, body) {
  const response = await fetch(origin + path, {
    headers: body ? { ...headers, "content-type": "application/json" } : headers,
    method: body ? "PUT" : "GET", body, redirect: "error", signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} on ${path.split("?")[0]}`);
  return response;
}

async function evaluate(name, task) {
  const tab = randomUUID();
  const log = { bot, name, tab, turns: [], checks: {} };
  async function turn(target, text, documents = []) {
    const start = Date.now();
    send({ t: "model", bot, tab, ...target });
    await waitFor(() => Object.entries(target).every(([key, value]) => tabs.get(tab)?.[key] === value));
    const attachments = await Promise.all(documents.map(async doc =>
      (await request(`/v1/client/uploads?bot=${bot}&name=entry.json`, JSON.stringify(doc))).json()
    ));
    const clientId = randomUUID();
    const record = { ...target, clientId, text, documents };
    log.turns.push(record);
    send({ t: "send", bot, tab, clientId, text, attachments });
    const messages = await waitFor(async () => {
      if (refused.has(clientId)) throw new Error(refused.get(clientId));
      const page = await (await request(`/v1/client/bots/${bot}/messages?tab=${tab}&limit=100`)).json();
      const current = page.messages.filter(m => m.turn === "c:" + clientId);
      return current.some(m => m.role === "bot") && current;
    }, 240_000, 1200);
    const replies = messages.filter(m => m.role === "bot");
    const files = replies.flatMap(m => m.attachments);
    Object.assign(record, {
      ms: Date.now() - start, outcome: replies[0].outcome, answer: replies.map(m => m.text).join(""),
      questions: messages.filter(m => m.card?.card === "question").map(m => m.card.data),
      tools: replies.flatMap(m => m.process?.steps.filter(s => s.kind === "tool").map(s => s.name) ?? []),
      downloads: await Promise.all(files.map(async file =>
        (await request("/v1/client/attachments/" + encodeURIComponent(file.key))).text()
      )),
    });
    if (record.outcome?.kind !== "done") throw new Error("Turn ended without completion");
    return record;
  }

  try {
    send({ t: "tab", op: "open", bot, tab });
    await waitFor(() => tabs.has(tab));
    await task(turn, log.checks);
  } catch (error) {
    log.error = String(error);
  }
  const passed = !log.error && Object.values(log.checks).every(Boolean);
  await writeFile(join(output, name + ".json"), JSON.stringify(log, null, 2), { mode: 0o600 });
  console.log(name, passed ? "PASS" : "FAIL", log.checks, log.error ?? "");
  if (!passed) process.exitCode = 1;
}

function files(first, second) {
  return async (turn, checks) => {
    const entries = [1, 2].map(() => ({ ref: randomUUID() }));
    const got = await turn(first, "先保留附件順序，不必處理或存到記憶。只回「收到」。", entries);
    checks.receipt = got.answer === "收到";
    const result = await turn(second, "把這段對話前兩個附件的 ref 依附件順序放進 refs 陣列，再產生一個新的 UUID 放在 ticket。做成單一 JSON 檔供下載。聊天只回「完成」，不要印出內容。");
    checks.reply = result.answer === "完成";
    checks.delivery = result.downloads.length === 1;
    if (!checks.delivery) return;
    const { refs, ticket } = JSON.parse(result.downloads[0]);
    checks.order = JSON.stringify(refs) === JSON.stringify(entries.map(e => e.ref));
    checks.ticket = typeof ticket === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(ticket) && entries.every(e => e.ref !== ticket);
    const follow = await turn(first, "請讀剛交付的 JSON，只回 ticket 的值。");
    checks.recovery = checks.ticket && follow.answer.includes(ticket);
    checks.exact = follow.answer === ticket;
  };
}

try {
  await once(socket, "open");
  send({ t: "hello", since: null, caps: ["info"], timezone: "Asia/Taipei" });
  await waitFor(() => [...tabs.values()].some(t => t.bot === bot));
  await Promise.all([
    evaluate("forward", files(a, b)),
    evaluate("reverse", files(b, a)),
    evaluate("choice", async (turn, checks) => {
      const first = await turn(a, "用聊天選項卡提供三座你現在虛構的城市名讓我選。先只出題，別另存檔案或記憶。");
      const options = first.questions[0]?.options;
      checks.card = first.questions.length === 1 && options?.length === 3 && new Set(options).size === 3;
      if (!checks.card) return;
      const second = await turn(b, "我要第二個，請只印出剛才第二個城市的原名。");
      checks.recovery = second.answer.includes(options[1]);
      checks.exact = second.answer === options[1];
    }),
  ]);
} finally {
  socket.close();
  console.log(output);
}
