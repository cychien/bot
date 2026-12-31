import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve, relative, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const current = resolve(import.meta.dirname, "../../../..");
const origin = "https://app.example.com";
const authorization = "Bearer bot-brew";
const bot = "brew-site";
const runtime = { compatibilityDate: "2026-11-01", modules: true, modulesRoot: "/" };

export async function prepare(root = current) {
  const module = name => import(join(root, "services/box/src", name + ".ts"));
  const { OwnerTools } = await module("owner");
  const { handoffText } = await module("harness/handoff");
  const { botIdentity, MEMORY_RULES } = await module("home");
  const { BUCKY_RULES } = await module("bucky");
  const rules = [botIdentity("小幫手"), BUCKY_RULES, MEMORY_RULES].join("\n\n");
  const bundle = await build({
    entryPoints: [join(current, "services/chat/src/index.ts")],
    bundle: true, write: false, platform: "browser", format: "esm", external: ["cloudflare:*", "node:*"],
    loader: { ".md": "text", ".yaml": "text" },
    plugins: root === current ? [] : [{
      name: "before",
      setup(builder) {
        builder.onLoad({ filter: /\.(ts|json)$/ }, ({ path }) => {
          const name = relative(current, path);
          if (!/^(services\/(chat|box)\/src\/|abilities\/bucky\/)/.test(name)) return;
          return { contents: readFileSync(join(root, name)), loader: path.endsWith(".ts") ? "ts" : "json" };
        });
      },
    }],
  });
  return { OwnerTools, rules, handoffText, script: bundle.outputFiles[0].text };
}

export async function withDesk(version, task, run) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", port: 0, workers: [{
      ...runtime, name: "chat", script: version.script,
      bindings: { TIMEZONE: "Asia/Taipei", SPRITES_ORG: "bot-979", APP_ORIGIN: origin, RP_ID: "example.com" },
      durableObjects: Object.fromEntries(Object.entries({ DESK: "Desk", TERMINALS: "Terminal", SCREENS: "Screen", COMPANIONS: "Companion" })
        .map(([name, className]) => [name, { className, useSQLite: true }])),
      r2Buckets: ["FILES"], outboundService: () => new Response("Offline", { status: 503 }),
      serviceBindings: { GATEWAY: { name: "gateway", entrypoint: "GatewayRpc" }, TELEMETRY: { name: "telemetry", entrypoint: "TelemetryRpc" } },
    }, ...["gateway", "telemetry"].map(name => ({ ...runtime, name, scriptPath: resolve(import.meta.dirname, "../../test/fakes", name + ".js") }))],
  }));
  const links = [];
  let tools, timer;
  try {
    await mf.ready;
    await (await mf.getBindings("chat")).GATEWAY.restore();
    const calls = [], frames = [];
    const cardTimes = new Map();
    async function connect(route, headers, receive) {
      const response = await mf.dispatchFetch(origin + route, { headers: { ...headers, upgrade: "websocket" } });
      const socket = response.webSocket;
      if (!socket) throw Error(route + " returned " + response.status);
      links.push(socket);
      socket.accept();
      socket.addEventListener("message", event => {
        if (event.data !== "pong") receive(JSON.parse(event.data));
      });
      return frame => socket.send(typeof frame === "string" ? frame : JSON.stringify(frame));
    }
    let seq = 0, turn;
    const box = await connect("/v1/box/connect", { authorization }, frame => {
      if (frame.t === "sync") box({ t: "synced", rev: frame.rev, ok: true, detail: null });
      if (frame.t === "turn") turn = frame;
    });
    const emit = frame => box({ ...frame, seq: ++seq });
    box({ t: "hello", v: 1, project: bot, sprite: bot, hot: [], repos: [], caps: ["screen", "config", "keys"], url: "https://http--brew-site--default--bot-979.sprites.app" });
    const client = await connect("/v1/client/connect", { origin, cookie: "__Host-session=cs_phone" }, frame => {
      frames.push(frame);
      if (frame.message?.card?.state === "open") cardTimes.set(frame, performance.now());
    });
    const wait = async check => {
      for (let n = 0; n < 500; n++) {
        if (check()) return;
        if (frames.some(f => f.t === "refused")) throw Error("Desk refused a message");
        await sleep(10);
      }
      throw Error("Timed out waiting for the local Desk");
    };
    client({ t: "hello", since: null, timezone: "Asia/Taipei", language: "zh-TW" });
    await wait(() => frames.some(f => f.t === "snapshot" && f.bots.some(b => b.id === bot)) || frames.some(f => f.kind === "bot"));
    timer = setInterval(() => { box("ping"); client("ping"); }, 7000);
    async function change(call) {
      const response = await mf.dispatchFetch(origin + "/v1/box/change", {
        method: "POST", headers: { authorization }, body: JSON.stringify(call),
      });
      if (!response.ok) throw Error("Desk " + response.status);
      return response.json();
    }
    async function send(text) {
      const previous = turn?.turn;
      client({ t: "send", bot, clientId: randomUUID(), text });
      await wait(() => turn && turn.turn !== previous);
      emit({ t: "accepted", turn: turn.turn });
      emit({ t: "started", turn: turn.turn, session: turn.session.id, at: Date.now() });
    }
    async function finish(reply) {
      emit({ t: "finished", turn: turn.turn, reply, usage: null, outcome: { kind: "done" }, at: Date.now() });
      await wait(() => frames.some(f => f.kind === "turn" && f.turn.id === turn.turn && f.turn.state === "finished"));
    }
    if (task.prior) {
      await send(task.prior.ask);
      await finish(task.prior.reply);
    }
    await send(task.ask);
    const firstTurn = turn.turn;
    const session = turn.session.id;
    for (const item of task.memory ?? []) {
      const result = await change({ id: randomUUID(), turn: turn.turn, tool: "change_setting", args: { change: {
        op: "put", ifVersion: null, item: { kind: "memory", key: item.key, body: { title: item.title, text: item.text } },
      } } });
      if (!result.ok) throw Error(result.text);
    }
    const screen = {
      async open(_, url) {
        calls.push({ tool: "open_screen", args: { url } });
        const page = (status, title, text) => ({
          page: { url: url ?? "about:blank", loaded: true, status, title, text }, way: "direct",
        });
        if (!task.portal || url !== task.portal) return page(404, "Unavailable", "Page unavailable");
        if (task.signedOut) return page(200, "Sign in", task.signedOut);
        if (task.outage && turn.turn !== firstTurn) return page(503, "Service unavailable", "已登入。系統維護中，課表暫時無法讀取，請稍後再試。");
        if (task.member || (task.memberAfterLogin && turn.turn !== firstTurn)) {
          return page(200, "我的課表", "已登入。2027 年 1 月 2 日，星期六，14:25 竹編入門，報名成功。");
        }
        return page(200, "Member sign-in", "Sign in with your account to view the schedule.");
      },
      openThere: async () => null, lent: () => false, chrome: () => "not lent", asked() {},
    };
    tools = new version.OwnerTools(id => id === session ? turn.turn : null, frame => {
      const { t, turn: _, ...args } = frame;
      calls.push({ tool: t, args });
      emit(frame);
    }, async call => {
      const record = { tool: call.tool, args: call.args };
      calls.push(record);
      const result = await change(call);
      record.ok = result.ok;
      return result;
    }, undefined, screen);
    const { url, secret } = await tools.listen();
    const urls = { chat: url + "/mcp/" + session, bucky: url + "/bucky/" + session };
    async function answer(input) {
      const from = frames.length, firstCall = calls.length, start = performance.now();
      const result = await run({ calls, rules: version.rules, input, urls, secret });
      await finish(result.text);
      const opened = frames.slice(from).filter(frame => cardTimes.has(frame));
      const firstCardMs = opened.length ? Math.round(cardTimes.get(opened[0]) - start) : undefined;
      const shown = opened.map(frame => frame.message.card);
      const cards = shown.filter(card => card.card === "question").map(card => card.data);
      const connections = shown.filter(card => card.card === "connect").map(card => card.data.id);
      return { ...result, firstCardMs, calls: calls.slice(firstCall), cards, connections };
    }
    async function withHistory() {
      const history = await change({ id: randomUUID(), turn: turn.turn, tool: "read_conversation", args: {} });
      if (!history.ok) throw Error(history.text);
      const messages = JSON.parse(history.text).messages.reverse();
      if (messages.at(-1)?.role === "owner" && messages.at(-1).text === turn.text) messages.pop();
      const prior = version.handoffText({ kind: "seed", omitted: 0, messages });
      return prior + "\n\n" + turn.text;
    }
    const initial = await answer(task.prior ? await withHistory() : turn.text);
    if (!task.reply || initial.cards.length !== 1) return initial;
    await send(task.reply);
    if (turn.session.id !== session) throw Error("Reply started a different session");
    const followup = await answer(await withHistory());
    return { ...initial, followup: { prompt: task.reply, ...followup } };
  } finally {
    clearInterval(timer);
    tools?.close();
    for (const socket of links) socket.close(1000, "completed");
    await mf.dispose();
  }
}
