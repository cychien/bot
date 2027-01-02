// What the web client's own rules say of these inputs, for the app's tests: how a reply splits into messages, what a turn
// draws, and each bot's stone. Run it after one of those rules changes: node apps/apple/scripts/fixtures.mjs
process.env.TZ = "Asia/Taipei";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const chat = new URL("../../../services/chat/", import.meta.url);
const { buildSync } = createRequire(new URL("package.json", chat))("esbuild");
const bundled = (from) => {
  const { outputFiles } = buildSync({ ...from, bundle: true, format: "esm", platform: "node", write: false });
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
};
const load = (path) => bundled({ entryPoints: [fileURLToPath(new URL(path, chat))] });

const { messagesIn, messagesSoFar, settled } = await load("web/src/bubbles.ts");
const { timeline, foldedBefore } = await load("web/src/timeline.ts");
const { stoneDesign, stoneTraits } = await load("web/src/stoneDesign.ts");
const { gemDesign, gemTraits } = await load("web/src/gemDesign.ts");
const { lookGround } = await load("web/src/lookGround.ts");
const moves = await load("web/src/ui/stoneMoves.ts");
const { progressOf } = await load("web/src/progress.ts");
const { moveMentions, replyMentions } = await load("web/src/mentions.ts");
const { describeRule, describeSchedule, sendsToInbox, setOffByOthers } = await load("src/automations.ts");
const { expectedUsage } = await load("src/usage.ts");
const { automationLine } = await load("web/src/automationLine.ts");
const { credentialInputs, grant } = await load("web/src/keyFields.ts");
const plans = await load("web/src/planText.ts");
const { activitySummary } = await load("web/src/history.ts");
const { connectionOf, visibleLogins } = await load("web/src/harnesses.ts");
const { parseSkill } = await load("src/skill.ts");
const { markdown } = await bundled({
  stdin: {
    contents: `import { unified } from "unified"; import parse from "remark-parse"; import gfm from "remark-gfm"; import cjk from "remark-cjk-friendly";
      const reader = unified().use(parse).use(gfm, { singleTilde: false }).use(cjk);
      export const markdown = (text) => reader.runSync(reader.parse(text)).children;`,
    resolveDir: fileURLToPath(chat),
  },
});

const LONG = "The checkout prices the cart, reserves stock and charges the card. ".repeat(12).trim();
const TEXTS = [
  "", "Done.", "找到了。\n\n\n最便宜的是週三的班機。\n要我訂嗎？", "a\n\nb\n\nc\n\nd\n\ne\n\nf",
  "Three left.\n\n- one\n- two\n\nWant them?", "See it.\n\n1. one\n\n2. two\n\nOk?", "Run this.\n\n```sh\na\n\nb\n```\n\nThen tell me.",
  "Prices.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n> quoted\n\nOk?", "Here is the mail:\n\nHi Ana,\n\nThe order shipped.\n\nBest",
  "I compared them.\n\n## Price\n\nA is cheaper.\n\n## Quality\n\nB is better.", `Short.\n\n${LONG}\n\nShort again.`,
  "主旨：付款提醒\n\n王小姐您好\n\n尾款還沒收到。\n\n謝謝", "**Subject:** Class moved\n\nHi all\n\nSee you on Friday.", "費用：4,800 元\n\n要我報名嗎？",
  "**重點**\n\n第一段。\n\n第二段。", "~~~\ncode\n\nmore\n~~~\n\nafter", "    indented\n\nnext", "Two ways:\n\n- fix the cart\n- drop it\n\n---\n\nWhich?",
  "👩‍💻 寫好了。\n\n🎉 看看", "It grew **a lot", "It grew **a lot*", "It grew **", "Run `npm te", "Run `", "See [the pull", "See [the pull](https://exa", "```md\n**not bold", "Found it.\n\n-", "Found it.\n\n1.",
];
const tool = { kind: "tool", id: "t", name: "Read", summary: "a.ts", failed: false };
const file = { key: "files/a/r.html", name: "r.html", mime: "text/html", size: 9 };
const text = (words, answer) => ({ kind: "text", text: words, ...(answer === undefined ? {} : { answer }) });
const TURNS = [
  { steps: [text("Checking."), tool, text("Here is the report."), { kind: "file", file }, { kind: "message", id: 7 }, tool], draft: "One more thing.\n\nIt" },
  { steps: [text("Checking."), tool, { kind: "said", from: 0, to: 27 }], reply: "Fixed.\n\nWant me to ship it?" },
  { steps: [text("D06 和 D07 中間有走道。", true), tool, { kind: "file", file }, { kind: "said", from: 0, to: 24 }], reply: "D06 和 D07 中間有走道。\n\n座位圖已附上。" },
  { steps: [text("Still open.", true), tool, { kind: "message", id: 8 }], reply: "Still open." },
  { steps: [text("Still open."), tool], reply: "Still open." },
  { steps: [text("Still open."), tool, { kind: "file", file }], reply: "Still open." },
  { steps: [tool], reply: "Done.", files: [file] },
  { steps: [{ kind: "said", from: 6, to: 9 }], reply: "One.\n\nTwo\n\nThree" },
  { steps: ["one", "two", "three", "four", "five", "six", "seven", "eight"].flatMap((words) => [text(words), tool]) },
  { steps: [text("👩‍💻 找到了。", true), tool, { kind: "said", from: 0, to: 9 }], reply: "👩‍💻 找到了。\n\n完成。" },
];
const bot = { id: "b", name: "Test", online: true, state: "ready", paused: false, job: null, model: null, efforts: {}, harness: "claude", harnesses: ["claude"], provider: "sprites", avatar: null, avatarSeed: "s" };
const turn = { id: "c:1", bot: "b", tab: "main:b", state: "started", steps: [] };
const up = { offline: false, lost: false };
const PROGRESS = [
  { bot: {}, turn: {}, steps: [] }, { bot: {}, turn: {}, steps: [tool] }, { bot: {}, turn: { stopping: true }, steps: [tool] }, { bot: { online: false }, turn: { stopping: true }, steps: [] },
  { bot: { online: false, paused: true }, turn: {}, steps: [] }, { bot: { online: false, alone: true, paused: true }, turn: {}, steps: [] }, { bot: { online: false, waiting: 1 }, turn: { state: "queued" }, steps: [] },
  { bot: { online: false, waiting: 3 }, turn: { state: "queued" }, steps: [] }, { bot: { online: false, unreachable: true }, turn: { state: "queued" }, steps: [] }, { bot: { online: false, unreachable: true }, turn: { state: "queued", retrying: true }, steps: [] },
  { bot: {}, turn: { stalled: "busy" }, steps: [] }, { bot: {}, turn: { stalled: "unreachable" }, steps: [] }, { bot: {}, turn: { state: "queued" }, steps: [], running: 5 }, { bot: {}, turn: {}, steps: [], writing: true },
  { bot: {}, turn: {}, steps: [tool], down: { offline: true, lost: false } }, { bot: {}, turn: { state: "queued" }, steps: [], down: { offline: true, lost: false } }, { bot: { online: false }, turn: {}, steps: [tool], down: { offline: false, lost: true } },
];
const EDITS = [
  ["ask @Ana now", "please ask @Ana now", [{ bot: "a", seed: "s", name: "Ana", start: 4 }]], ["ask @Ana now", "ask @An now", [{ bot: "a", seed: "s", name: "Ana", start: 4 }]],
  ["👋 @Ana", "👋👋 @Ana", [{ bot: "a", seed: "s", name: "Ana", start: 3 }]], ["@Ana hi", "x@Ana hi", [{ bot: "a", seed: "s", name: "Ana", start: 0 }]], ["@Ana and @Bo", "@Ana, @Bo", [{ bot: "a", seed: "s", name: "Ana", start: 0 }, { bot: "b", seed: "t", name: "Bo", start: 9 }]],
  ["@Ana ", "@Ana幫我查", [{ bot: "a", seed: "s", name: "Ana", start: 0 }]], ["@Ana 查", "請@Ana 查", [{ bot: "a", seed: "s", name: "Ana", start: 0 }]],
];

const SCHEDULES = [
  { cron: "0 9 * * *", prompt: "Sum it up." }, { cron: "5 7 * * 1-5", prompt: "Sum it up.", tookMs: 240_000 }, { cron: "30 18 * * 0", prompt: "Sum it up." }, { cron: "7 * * * *", prompt: "Look." }, { cron: "*/15 * * * *", prompt: "Look." },
  { cron: "0 */6 * * *", prompt: "Look." }, { cron: "*/5 8-18 * * mon-fri", prompt: "Look.", check: "return null" }, { cron: "*/5 * * * *", prompt: "", check: "#!/bin/sh\ntrue" }, { cron: "0 9 1,15 * 5", prompt: "Look." }, { cron: "0 9 * feb *", prompt: "Look." }, { cron: "61 9 * * *", prompt: "Look." }, { cron: "nonsense", prompt: "Look." },
];
const EVENTS = [
  { trigger: { on: "event", event: "github.issue", connection: "github", place: "cychien/bot", filter: {}, from: "anyone" } }, { trigger: { on: "event", event: "google.mail", connection: "google", place: null, filter: { thread_id: "t1" }, from: "anyone", once: true, until: "2027-01-04T18:00", timezone: "Asia/Taipei" } },
  { trigger: { on: "event", event: "slack.message", connection: "slack", place: null, filter: { channel_name: "sales", thread: "no" }, from: "allowed", reply: "silent" } }, { trigger: { on: "event", event: "slack.mention", connection: "slack", place: null, filter: { thread: "yes" }, from: "owner" } },
  { trigger: { on: "event", event: "webhook.received", connection: "shop-orders", place: null, filter: { kind: "refund" }, from: "anyone" }, connection: "Shop orders" }, { trigger: { on: "event", event: "mail.received", connection: "invoices", place: null, filter: {}, from: "anyone" } },
  { trigger: { on: "event", event: "google.mail", connection: "google", place: null, filter: { from: "a@b.co", verified: "yes" }, from: "anyone" }, alert: { when: "A customer cancels", repeat: "each" } }, { trigger: { on: "event", event: "calendar.moved", connection: "google", place: null, filter: {}, from: "owner" }, inbox: true },
];
const key = (definition, provider = "api") => ({ provider, operations: ["request"], definition, reason: "For the report" });
const extra = [{ key: "account-id", header: "X-Account-Id", reason: "It asks for the account" }];
const KEYS = [
  { pending: true, proposal: key({ host: "api.cloudflare.com", auth: "bearer" }), secrets: { token: "abcdefgh" } }, { pending: true, proposal: key({ host: "api.x.co", auth: "x-api-key" }), secrets: { "api-key": "abcdefgh" } },
  { pending: true, proposal: key({ host: "api.twilio.com", auth: "basic" }), secrets: { "basic.username": "u", "basic.password": "abcdefgh" } }, { pending: true, proposal: key({ host: "api.x.co", auth: "headers", fields: [{ key: "client-id", header: "X-Client-Id" }, { key: "shop-api-token", header: "X-Shop-Token" }] }), secrets: { "client-id": "abcdefgh", "shop-api-token": "abcdefgh" } },
  { pending: true, proposal: key({ vars: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "DATABASE_URL"] }, "env"), secrets: { AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b", DATABASE_URL: "c" } }, { pending: true, proposal: { provider: "stripe", operations: ["balance"], reason: "To see the balance" }, secrets: { credential: "abcdefgh" } },
  { proposal: key({ host: "api.x.co", auth: "bearer" }), expansion: key({ host: "api.x.co", auth: "bearer", extra }), secrets: { "account-id": "abcdefgh" } }, { proposal: key({ host: "api.x.co", auth: "bearer", extra }), secrets: { "account-id": "abcdefgh" } },
];
const NOW = Date.UTC(2026, 11, 30, 4);
const LINES = [
  { on: "once", when: null, at: Date.UTC(2026, 11, 31, 7), timezone: null }, { on: "schedule", when: "Every day at 09:00", at: null, timezone: "Asia/Taipei" }, { on: "schedule", when: "Weekdays at 09:00", at: null, timezone: "Europe/London" },
  { on: "event", when: "Anyone sends you mail in Gmail", at: Date.UTC(2027, 0, 4, 10), timezone: null }, { on: "schedule", when: "Every 15 minutes", at: Date.UTC(2026, 11, 30, 12), timezone: "Asia/Taipei" },
];
const HOUR = 3600;
const GB = 1024 ** 3;
const plan = { plan: "plus", name: "Plus", periodEnd: NOW + 12 * 86_400_000, endsAt: null, paymentDue: false, beta: false, usedSeconds: 41.35 * HOUR, includedSeconds: 80 * HOUR, extra: null, running: 5, bots: 20, byBot: [], space: null, offers: { plus: false, manage: false } };
const PLANS = [
  {}, { usedSeconds: 0 }, { usedSeconds: 80 * HOUR }, { usedSeconds: 81 * HOUR, extra: { limitUsd: 20, mostUsd: 100, usd: 0, seconds: 40 * HOUR } }, { includedSeconds: null, bots: null, running: null }, { endsAt: NOW + 86_400_000 },
  { periodEnd: NOW + 60_000 }, { periodEnd: NOW + 3_600_000, forecast: { runsOutAt: null } }, { forecast: { runsOutAt: NOW + 5 * 86_400_000 } }, { usedSeconds: 79.999 * HOUR, forecast: { runsOutAt: null } },
];
const USES = [{ seconds: 26.5, onSeconds: 17.2, cloudSeconds: 0.4 }, { seconds: 1.25, onSeconds: 1, cloudSeconds: 0 }, { seconds: 0.5, onSeconds: 0, cloudSeconds: 0.5 }, { seconds: 0, onSeconds: 0, cloudSeconds: 0 }, { seconds: 0.01, onSeconds: 1, cloudSeconds: 0 }];
const SPACES = [[8.4, 25, null], [31, 25, null], [31, 25, 86_400_000], [31, 25, -86_400_000], [25.02, 25, null], [400, 25, null]];
const version = { id: 1, kind: "profile", key: "", version: 1, at: NOW, removed: false, undoes: null, author: "user" };
const CHANGES = [
  {}, { roleOnly: true }, { kind: "skill", key: "weekly", added: true }, { kind: "skill", key: "weekly", removed: true }, { kind: "skill", key: "weekly", toggle: { name: "weekly", enabled: false } }, { kind: "memory", key: "m1", memoryTitle: "Short answers" },
  { kind: "automation", key: "r1", automationTitle: "Morning brief", ran: true, removed: true }, { kind: "automation", key: "r1", automationTitle: "New orders", rule: true, undoes: 4 }, { kind: "ability", key: "coding", fixed: true }, { kind: "role", key: "" },
];
const login = (id, provider, label, state, createdAt, kind = "subscription") => ({ id, provider, kind, label, state, createdAt });
const LOGINS = [
  { logins: [], defaults: {} }, { logins: [login("a", "anthropic", "Claude subscription", "ok", 1), login("b", "openai", "ChatGPT (ana@example.com)", "expired", 1), login("c", "openai", "ChatGPT (Ana@example.com)", "ok", 2)], defaults: { anthropic: "a", openai: "c" } },
  { logins: [login("b", "openai", "ChatGPT (ana@example.com)", "ok", 1), login("c", "openai", "ChatGPT (ana@example.com)", "ok", 2), login("d", "openai", "API key …1234", "ok", 3, "api-key")], defaults: { openai: "b" } },
  { logins: [login("a", "anthropic", "Claude subscription", "expired", 1)], defaults: { anthropic: "a" } },
];
const manifest = (front) => ({ path: "SKILL.md", text: `---\n${front}\n---\n\nDo it.` });
const SKILLS = [
  [manifest("name: weekly\ndescription: \"The weekly report\"")], [manifest("name: weekly")], [{ path: "SKILL.md", text: "Do it." }], [manifest("description: x"), { path: "scripts/a.py", text: "" }], [manifest("description: x"), { path: "../a.py", text: "" }],
  [manifest("description: x"), { path: "skill.MD", text: "" }], [manifest("description: x"), { path: "a.txt", text: "a".repeat(400_001) }], [],
];

const named = (id, name, avatarSeed = `${id}-seed`) => ({ ...bot, id, name, avatarSeed });
const [scoutLee, scout, abc] = [named("lee", "Scout Lee"), named("scout", "Scout"), named("abc", "Abc")];
const REPLIES = [
  ["問 @Scout Lee 和 @Scout，@Scout Lee目前空閒。", [scout, scoutLee]], ["Nobody here", [scout]], ["@Scout", [scout, named("other", "Scout")]], ["@Scout", [scout, named("other", "Scout")], [{ bot: "scout", seed: "old", name: "Scout", start: 0 }]],
  ["test@Abc.com @Abc.dev @Abcd @Unknown https://example.org/@Abc (@Abc) @Abc. @Abc", [abc]], ["👋 @小幫手，👩‍💻@Abc", [abc, named("help", "小幫手")]], ["@@Abc @Abc@Abc @Abc-1 @Abc/x", [abc]], ["@Ann said, once", [scout], [{ bot: "ann", seed: "a", name: "Ann", start: 3 }]],
];

const BESIDE = ["", " ", "中", "，", "：", "「", "」", ":", "(", "✅", "한"];
const EMPHASIZED = ["重點", "重點：", "「重點」", "(重點)", "$100", "`code`", "[連結](https://a.co/x)", "_重點_"];
const EMPHASES = BESIDE.flatMap((before) => BESIDE.flatMap((after) => EMPHASIZED.map((words) => `甲${before}**${words}**${after}乙`)));
const NESTING = "`*/~";
/** Words with the marks around each run of them, as RichTextTests writes them. */
const inShort = (nodes) => {
  const runs = [];
  const walk = (node, marks, url) => {
    if (node.children) return node.children.forEach((child) => walk(child, marks + ({ strong: "*", emphasis: "/", delete: "~" }[node.type] ?? ""), node.url ?? url));
    if (node.type === "inlineCode") marks += "`";
    const last = runs.at(-1);
    if (last?.marks === marks && last.url === url) last.words += node.value;
    else runs.push({ words: node.value, marks, url });
  };
  nodes.forEach((node) => walk(node, "", undefined));
  return runs.map(({ words, marks, url }) => {
    const marked = [...NESTING].reduce((all, mark) => (marks.includes(mark) ? mark + all + mark : all), words);
    return url ? `[${marked}](${url})` : marked;
  }).join("");
};

/** The first seed of each kind of ground, which is large. */
const GROUNDS = [
  ...Map.groupBy(Array.from({ length: 200 }, (_, i) => `reference-${i}`), (seed) => stoneTraits(seed).pattern).values(),
  ...Map.groupBy(Array.from({ length: 400 }, (_, i) => `gem-${i}`), (seed) => `${gemTraits(seed).cut} ${gemTraits(seed).finish === "opal"}`).values(),
].map(([seed]) => seed);
const numbers = (words) => (words.match(/-?[\d.]+/g) ?? []).map(Number);
const EASES = { linear: [0, 0, 1, 1], "ease-in": [0.42, 0, 1, 1], "ease-out": [0, 0, 0.58, 1], "ease-in-out": [0.42, 0, 0.58, 1] };
/** Each frame as `[at, x, y, wide, tall, degrees, opacity, ...ease]`. */
const frames = (ms, keyframes = []) => keyframes.map(({ offset, translate = "0 0", scale = "1 1", rotate = "0deg", opacity = 1, easing = "linear" }, i) => {
  const [wide, tall = wide] = numbers(scale);
  const [x, y] = numbers(translate.replaceAll("px", ""));
  return [(offset ?? i / (keyframes.length - 1)) * ms, x, y, wide, tall, ...numbers(rotate), opacity, ...(EASES[easing] ?? numbers(easing.replace("cubic-bezier", "")))];
});
const MOVES = { hop: moves.hops([6], 0.8), hops: moves.hops([13, 6, 3], 1.1), flip: moves.flip(-1, 1.25), wiggle: moves.WIGGLE, nod: moves.NOD, tilt: moves.tilt(-9, 1700) };

const fixtures = {
  grounds: GROUNDS.map((seed) => {
    const { marks, ...ground } = lookGround(seed);
    return { seed, ...ground, marks: marks.map(({ path, width, calm, vivid }) => ({ path, width, calm: numbers(calm), vivid: numbers(vivid) })) };
  }),
  moves: Object.entries(MOVES).map(([name, { ms, body, eyes, shadow, spin, landings = [] }]) => ({ name, ms, body: frames(ms, body), eyes: frames(ms, eyes), shadow: frames(ms, shadow), spin: frames(ms, spin), landings })),
  plans: PLANS.map((change) => ({ ...plan, ...change })).map((view) => ({ view, now: NOW, says: [plans.botsLine(view), view.includedSeconds === null ? "Resets in 12 days, on Jan 11." : plans.hoursLine(view, NOW), plans.paceLine(view)] })),
  uses: USES.map((use) => ({ bot: "b", parts: null, ...Object.fromEntries(Object.entries(use).map(([name, value]) => [name, value * HOUR])) })).map((use) => ({ use, says: plans.onLine(use) })),
  spaces: SPACES.map(([used, included, from]) => ({ bytes: used * GB, includedBytes: included * GB, seconds: 0, countsFrom: from && NOW + from })).map((space) => ({ space, now: NOW, says: plans.overLine(space, NOW), sizes: [plans.size(space.bytes), plans.size(space.includedBytes)] })),
  changes: CHANGES.map((change) => ({ ...version, ...change })).map((change) => ({ change, says: activitySummary(change) })),
  logins: LOGINS.map((settings) => ({ settings: { ...settings, bots: {} }, claude: connectionOf(settings.logins, "claude"), codex: connectionOf(settings.logins, "codex"), shown: visibleLogins(settings.logins, settings.defaults.openai).map(({ id }) => id) })),
  skills: SKILLS.map((files) => ({ files, says: parseSkill(files) })).map(({ files, says }) => ({ files, isGood: typeof says !== "string", description: says.description ?? null })),
  emphases: EMPHASES.map((text) => ({ text, says: inShort(markdown(text)) })),
  bubbles: TEXTS.map((text) => ({ text, messages: messagesIn(text), soFar: messagesSoFar(text), settled: settled(text) })),
  growing: TEXTS.filter((text) => text.length < 200).map((text) => ({ text, soFar: Array.from({ length: text.length + 1 }, (_, end) => end).filter((end) => text.slice(0, end).isWellFormed()).map((end) => ({ end, messages: messagesSoFar(text.slice(0, end)) })) })),
  turns: TURNS.map((turn) => {
    const items = timeline(turn.steps, turn);
    return { ...turn, items: items.map((item) => ({ id: item.key, passing: item.passing ?? false, growing: item.growing ?? false, shows: item.kind === "words" ? item.text : item.kind === "file" ? item.file.name : String(item.id) })), folded: foldedBefore(items) };
  }),
  progress: PROGRESS.map(({ bot: b, turn: t, steps, running = 0, writing = false, down = up }) => ({ bot: { ...bot, ...b }, turn: { ...turn, ...t }, steps, running, writing, down, says: progressOf({ ...bot, ...b }, { turn: { ...turn, ...t }, steps }, running, writing, down) })),
  mentions: EDITS.map(([before, after, mentions]) => ({ before, after, mentions, moved: moveMentions(before, after, mentions) })),
  replies: REPLIES.map(([text, bots, selected = []]) => ({ text, bots, selected, found: replyMentions(bots, selected)(text) })),
  schedules: SCHEDULES.map(({ cron, prompt, check, tookMs }) => ({ cron, prompt, check, tookMs, says: describeSchedule(cron), usage: expectedUsage({ trigger: { on: "schedule", cron, timezone: "UTC" }, prompt, check }, tookMs) })),
  events: EVENTS.map(({ connection, ...body }) => ({ body, connection, says: describeRule(body.trigger, connection), inbox: sendsToInbox(body), others: setOffByOthers(body.trigger) })),
  keys: KEYS.map(({ secrets, ...connection }) => ({ connection: { id: "k", provider: "api", label: "K", canAsk: [], ...connection }, secrets, inputs: credentialInputs(connection), grant: grant(connection, secrets) })),
  lines: LINES.map((data) => ({ data, says: automationLine({ title: "", paused: false, ...data }, NOW, "Asia/Taipei") })),
  stones: [...Array.from({ length: 60 }, (_, i) => `reference-${i}`), "3f0c5d6e-1a2b-4c3d-8e9f-001122334455", "小石頭", ""].map((seed) => {
    const { path, width, height, angle, spacing, gaze, highlight, body, shadow, cast, accent, quartz, markings, opacity, specks } = stoneDesign(seed);
    return { seed, path, width, height, angle, spacing, gaze, colors: [highlight, body, shadow, cast, accent, quartz], markings, opacity, specks };
  }),
  gems: [...Array.from({ length: 64 }, (_, i) => `gem-${i}`), "gem-3f0c5d6e-1a2b-4c3d-8e9f-001122334455"].map((seed) => {
    const { edges, highlight, body, edge, cast, ...gem } = gemDesign(seed);
    return { seed, ...gem, colors: [highlight, body, edge, cast] };
  }),
};
const out = new URL("../BuckyKit/Tests/BuckyKitTests/Fixtures/", import.meta.url);
mkdirSync(out, { recursive: true });
for (const [name, value] of Object.entries(fixtures)) writeFileSync(new URL(`${name}.json`, out), JSON.stringify(value, null, 1) + "\n");
console.log(Object.entries(fixtures).map(([name, list]) => `${name} ${list.length}`).join(", "));
