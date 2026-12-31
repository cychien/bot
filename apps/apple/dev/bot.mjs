// A bot's machine that follows a script: it says what its owner's message asks for, over the same frames as a real one.
import { randomBytes, randomUUID } from "node:crypto";
import { get } from "node:https";
import { text as read } from "node:stream/consumers";
import { connect as secure } from "node:tls";
import { Companion } from "../../../services/box/src/companion/companion.ts";
import { DRAFT_MS } from "../../../services/box/src/link.ts";
import { samples } from "./samples.mjs";
import { showScreen } from "./screen.mjs";
import { Terminals } from "./terminal.mjs";

/** How many letters a model adds between two drafts: never the same number twice. */
const BURSTS = [14, 31, 8, 44, 22, 3, 27];

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

const MODELS = [
  { value: "claude-opus-5-6", name: "Opus 5.6", description: "Most capable", efforts: ["low", "medium", "high", "max"] },
  { value: "claude-sonnet-5-6", name: "Sonnet 5.6", description: "Balanced", efforts: ["low", "medium", "high"] },
  { value: "claude-haiku-5-5", name: "Haiku 5.5", description: "Fastest", efforts: [] },
];
const COMMANDS = [
  { name: "auto", description: "Finish the work and merge it alone" },
  { name: "compact", description: "Shorten the conversation" },
  { name: "review", description: "Review the current change" },
];

export class ScriptedBot {
  seq = Date.now();
  running = new Map();
  terminals = new Terminals(this);

  constructor({ origin, token, bot, sprite, worktrees = [] }) {
    Object.assign(this, { origin, token, bot, sprite, worktrees });
    this.companion = new Companion({ desk: origin.replace(/^http/, "ws"), botToken: token }, (wants) => this.send({ t: "companion", wants }));
  }

  connect() {
    const headers = { authorization: `Bearer ${this.token}` };
    const socket = (this.socket = new WebSocket(`${this.origin.replace(/^http/, "ws")}/v1/box/connect`, { headers }));
    socket.onopen = () => {
      const caps = ["config", "info", "steer", "steer-now", "choice", "files", "screen", "terminal", "native-start", "check", "worktrees", "unattended", "keys", "release", "companion"];
      this.send({ t: "hello", v: 1, project: this.bot, sprite: this.sprite, url: `https://http--${this.sprite}--default--bot-979.sprites.app`, hot: [], repos: [], harnesses: ["claude", "codex"], caps });
      this.send({ t: "commands", commands: COMMANDS });
      this.send({ t: "models", models: MODELS });
      this.send({ t: "models", harness: "codex", models: [{ value: "gpt-6.2-sol", name: "GPT-6.2-Sol", description: "Codex", efforts: ["low", "medium", "high"] }] });
      this.send({ t: "worktrees", list: this.worktrees });
      this.pings = setInterval(() => {
        socket.send("ping");
        this.companion.look();
      }, 10_000);
    };
    socket.onmessage = ({ data }) => data !== "pong" && this.hear(JSON.parse(data)).catch((error) => console.error(`${this.bot}: ${error.stack}`));
    socket.onclose = () => {
      clearInterval(this.pings);
      if (!this.stopped) setTimeout(() => this.connect(), 1000);
    };
  }

  stop() {
    this.stopped = true;
    this.companion.close();
    for (const turn of this.running.values()) turn.end({ kind: "interrupted" });
    this.socket.close();
  }

  send(frame) {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(frame));
  }

  durable(frame) {
    this.send({ ...frame, seq: ++this.seq });
  }

  async hear(frame) {
    if (frame.t === "sync") this.send({ t: "synced", rev: frame.rev, ok: true, detail: null });
    if (frame.t === "file") await this.handOver(frame);
    if (frame.t === "screen") await showScreen(this.origin, this.token, frame.ticket, this.nextScreen);
    if (frame.t === "attach") this.terminals.attach(frame);
    if (frame.t === "detach") this.terminals.detach(frame);
    if (frame.t === "companion") this.companion.told(frame);
    if (frame.t === "companion-link") this.companion.linked(frame);
    if (frame.t === "stop") this.running.get(frame.session)?.end({ kind: "stopped" });
    if (frame.t === "steer") {
      const turn = this.running.get(frame.session);
      if (turn?.id !== frame.target || !turn.reads) return;
      this.durable({ t: "steered", turn: frame.turn, target: frame.target, session: frame.session, at: Date.now() });
      turn.steered.push(frame.text);
    }
    if (frame.t === "turn") {
      const turn = new Turn(this, frame);
      this.running.set(frame.session.id, turn);
      try {
        await turn.run();
      } catch (error) {
        if (error !== STOPPED) turn.end({ kind: "error", message: String(error) });
      }
      if (this.running.get(frame.session.id) === turn) this.running.delete(frame.session.id);
    }
  }

  /** The owner opened a link to a file of this machine. */
  async handOver({ id, path }) {
    const file = samples[path.split("/").at(-1)];
    if (!file) return this.send({ t: "file", id, error: `There is no ${path} on this computer.` });
    await this.upload({ ask: id }, path.split("/").at(-1), file);
  }

  async upload(owner, name, bytes) {
    const query = new URLSearchParams({ ...owner, id: randomUUID(), name });
    const response = await fetch(`${this.origin}/v1/box/artifacts?${query}`, { method: "PUT", body: bytes, headers: { authorization: `Bearer ${this.token}` } });
    if (!response.ok) throw new Error(`${name}: ${response.status} ${await response.text()}`);
  }
}

/** What a website says to whoever comes from the owner's computer. */
async function visit(companion, host) {
  const stream = await companion.open("network", `tcp:${host}:443`);
  const response = await new Promise((answered, failed) => {
    get({ host, createConnection: () => secure({ socket: stream, servername: host }), headers: { "user-agent": "Mozilla/5.0" } }, answered).on("error", failed);
  });
  return { status: response.statusCode, body: await read(response) };
}

const STOPPED = Symbol("stopped");

/** The owner's own words, without what stands before them when they named this bot in another chat. */
const said = (text) => text.startsWith("The owner tagged you") ? text.slice(text.indexOf("\n\n") + 2) : text;

class Turn {
  steps = [];
  /** Whether it takes in what its owner says while it works. */
  reads = false;
  steered = [];

  constructor(bot, { turn, session, text }) {
    Object.assign(this, { bot, id: turn, session: session.id, text: said(text) });
  }

  end(outcome, reply = "") {
    if (this.ended) return;
    this.ended = true;
    this.bot.durable({ t: "finished", turn: this.id, outcome, reply, usage: null, at: Date.now() });
  }

  async pause(ms) {
    await wait(ms);
    if (this.ended) throw STOPPED;
  }

  /** `rest`: for how long it stops in the middle, as a model does that thinks. */
  async write(text, { answer = true, rest = 0 } = {}) {
    for (let end = 0, burst = 0; end < text.length; burst += 1) {
      const half = end < text.length / 2;
      end = Math.min(text.length, end + BURSTS[burst % BURSTS.length]);
      this.bot.send({ t: "delta", turn: this.id, text: text.slice(0, end) });
      await this.pause(DRAFT_MS + (half && end >= text.length / 2 ? rest : 0));
    }
    this.say(text, answer);
  }

  step(step) {
    this.steps.push(step);
    this.bot.send({ t: "progress", turn: this.id, steps: [step] });
  }

  say(text, answer = true) {
    this.step({ kind: "text", text, answer });
  }

  async tool(name, summary, ms = 900, { detail = summary, result = "ok", failed = false } = {}) {
    const id = randomUUID();
    this.step({ kind: "tool", name, summary, id, detail });
    await this.pause(ms);
    this.step({ kind: "result", id, text: result, failed });
  }

  async bucky(tool, args) {
    const response = await fetch(`${this.bot.origin}/v1/box/change`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.bot.token}`, "content-type": "application/json" },
      body: JSON.stringify({ id: randomUUID(), turn: this.id, tool, args }),
    });
    const answer = await response.json();
    if (!answer.ok) throw new Error(`${tool}: ${answer.text}`);
    return answer;
  }

  file(name) {
    return this.bot.upload({ turn: this.id }, name, samples[name]);
  }

  ask(question, options = [], more = {}) {
    this.bot.durable({ t: "ask", turn: this.id, question, options, multi: false, ...more });
  }

  answerAtOnce() {
    this.bot.durable({ t: "started", turn: this.id, session: this.session, at: Date.now() });
    this.end({ kind: "done" }, NUMBERED[Number(this.text.match(/\d+/)[0]) % NUMBERED.length]);
  }

  async run() {
    this.bot.durable({ t: "accepted", turn: this.id });
    if (/^#\d/.test(this.text)) return this.answerAtOnce();
    await this.pause(500);
    this.bot.durable({ t: "started", turn: this.id, session: this.session, at: Date.now() });
    await this.pause(500);
    const [, script] = SCRIPTS.find(([asked]) => asked.test(this.text)) ?? [null, hello];
    this.end({ kind: "done" }, (await script(this)) ?? this.steps.findLast((step) => step.kind === "text")?.text ?? "");
  }
}

/** What many messages in a row get, so that a long chat is there within seconds. */
const NUMBERED = [
  "Done.",
  "Wednesday had no campaign mail, and Tuesday’s sent about 1,900 people. That’s the whole drop.",
  "三件事：\n\n- 首頁標題改短了\n- 圖片改成延遲載入\n- 測試都通過",
  "I moved the button up, and the page now says the price before it asks for an address.\n\nThe old wording is still in `pricing.md`, should you want it back.",
];

async function hello(turn) {
  // Time for its owner to be elsewhere by then.
  if (/later/i.test(turn.text)) await turn.pause(6000);
  const reply = `Got it: “${turn.text.slice(0, 80)}”.\n\nI can show you **markdown**, a *file*, a question, a connection, an approval, or a routine. Just say which.\n\n**試試看：**輸入 \`work\` 看我工作的樣子。`;
  await turn.write(reply);
}

const SCRIPTS = [
  [/markdown/i, (turn) => turn.write(samples.markdown)],
  [/story/i, (turn) => turn.write(samples.story, { rest: /slow/i.test(turn.text) ? 4000 : 0 })],
  [/\b(long|work)\b/i, async (turn) => {
    const isLong = /long/i.test(turn.text);
    turn.reads = true;
    await turn.write("I’ll look at the site first.", { answer: false });
    for (let i = 0; i < (isLong ? 60 : 2); i++) {
      await turn.tool("Read", "src/pages/index.astro");
      await turn.tool("Bash", "npm test", 1500, { result: "12 passed" });
      await turn.tool("Edit", "src/pages/index.astro", 900, { failed: i === 1, result: i === 1 ? "The file changed since it was read." : "ok" });
    }
    await turn.write("The tests pass, so I’m checking the page itself now.", { answer: false });
    await turn.tool("WebFetch", "https://example.com");
    if (turn.steered.length) await turn.write(`You also said: “${turn.steered.join("”, “")}”.`);
    await turn.write("The home page loads in 0.8 s now, down from 2.1 s.\n\n- images are lazy\n- the font is local\n- one script is gone");
  }],
  [/files?\b/i, async (turn) => {
    await turn.write("Here is everything I made.", { answer: false });
    for (const name of ["chart.png", "report.pdf", "sales.csv", "page.html", "notes.md"]) await turn.file(name);
    await turn.write("The chart shows the last six months. The numbers are in [sales.csv](outputs/sales.csv).");
  }],
  [/pictures/i, async (turn) => {
    for (const name of ["hills.png", "tower.png", "chart.png"]) await turn.file(name);
    await turn.write("The same evening twice, and the chart.");
  }],
  // One that takes a while to download: "heavy".
  [/heavy/i, async (turn) => {
    await turn.bot.upload({ turn: turn.id }, "backup.zip", randomBytes(20 * 1024 * 1024));
    return "The backup is 20 MB.";
  }],
  [/several|multi/i, async (turn) => {
    turn.ask("Which pages should I translate?", ["Home", "Pricing", "Docs", "Blog"], { multi: true, context: "Each page takes about **ten minutes**. I start with the first one you pick." });
    return "Pick the pages and I’ll start.";
  }],
  // What opening the screen comes to from now on: "screen idle", "screen fail", "screen setup", "screen waits", "screen ok".
  [/^screen (idle|fail|setup|waits|ok)$/i, async (turn) => {
    turn.bot.nextScreen = turn.text.split(" ")[1].toLowerCase();
    return `The screen now shows “${turn.bot.nextScreen}”.`;
  }],
  [/screen/i, async (turn) => {
    turn.ask("Sign in to the shop, then tell me.", ["I signed in"], { screen: true, context: "The page is open in my browser. It asks for a code from your phone." });
    return "I need you to sign in.";
  }],
  [/^(?!approximate).*(location|photo|documents)/i, async (turn) => {
    const [share, question, context] = /location/i.test(turn.text) ? ["location", "Where should the café be near?", "I look for ones that are open now."]
      : /photo/i.test(turn.text) ? ["photo", "Can you show me the damaged part?", "A close picture with some light is enough."]
        : ["files", "Which documents should I read?", "The contract, and anything you sent them about it."];
    turn.ask(question, [], { share, context });
    return "I need one thing from you.";
  }],
  [/open question/i, async (turn) => {
    turn.ask("What should the headline say?");
    return "I need the headline.";
  }],
  [/ask|question/i, async (turn) => {
    turn.ask("Which color should the button have?", ["Dark ink", "Hat yellow, as in the logo", "Plain white with a line around it"], { context: "It is the only button on the page. [The draft](https://example.com) shows it in yellow." });
    return "I need one decision from you.";
  }],
  [/google|github|slack/i, async (turn) => {
    const [provider, reason] = /google/i.test(turn.text) ? ["google", "Read the mail you asked me to sum up."]
      : /github/i.test(turn.text) ? ["github", "Open a pull request with the fix."] : ["slack", "Answer your team where they ask."];
    await turn.bucky("request_connector", { id: provider, provider, reason });
    return "Connect it and I go on.";
  }],
  [/address/i, async (turn) => {
    await turn.bucky("request_connector", { id: `orders-${randomUUID().slice(0, 4)}`, provider: "webhook", name: "Shop orders", reason: "Tell you about each order as it comes.", steps: "1. Open **Settings > Webhooks** in your shop.\n2. Add the address below for `orders/create`." });
    return "Give your shop this address.";
  }],
  [/variables/i, async (turn) => {
    await turn.bucky("request_connector", { id: `aws-${randomUUID().slice(0, 4)}`, provider: "env", name: "AWS", reason: "Upload the pictures to your bucket.", definition: { vars: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"] }, steps: "1. [Open the console](https://console.aws.amazon.com/iam).\n2. Create an access key for one bucket." });
    return "I need two keys for AWS.";
  }],
  [/requests/i, async (turn) => {
    const definition = { host: "api.tickets.example.com", auth: "bearer", routes: { "open-tickets": { method: "GET", path: "/v2/tickets", inputs: { status: "string" }, rows: "tickets", fields: ["id", "title", "status"] } } };
    await turn.bucky("request_connector", { id: `tickets-${randomUUID().slice(0, 4)}`, provider: "custom", operations: ["open-tickets"], reason: "Count the open tickets.", definition });
    return "I need a key for your ticket system.";
  }],
  [/connect|key/i, async (turn) => {
    await turn.bucky("request_connector", { id: "cloudflare", provider: "api", reason: "Change your DNS records.", definition: { host: "api.cloudflare.com", auth: "bearer" }, steps: "1. [Open the token page](https://dash.cloudflare.com/profile/api-tokens).\n2. Create a token that may edit DNS." });
    return "I need a key for Cloudflare.";
  }],
  [/^\[bot\] The owner (approved|denied)/, (turn) => turn.write(`You ${/approved/.test(turn.text) ? "allowed it, so I went on: 2 keywords, 12,400 searches a month" : "said no, so I left it"}.`)],
  [/approv/i, async (turn) => {
    const ticket = `t_${randomUUID().slice(0, 8)}`;
    const approveUrl = `${turn.bot.origin}/__dev/approve?${new URLSearchParams({ ticket, session: turn.session })}`;
    const notice = { kind: "ticket", ticket, machine: turn.bot.sprite, session: turn.session, operation: "dataforseo.search-volume", priceUsd: 0.09, detail: "2 keywords (coffee, tea)", approveUrl };
    await fetch(`${turn.bot.origin}/__dev/notice`, { method: "POST", body: JSON.stringify(notice) });
    return "This costs money, so it waits for your OK.";
  }],
  [/rule/i, async (turn) => {
    const trigger = { on: "event", connection: "slack", event: "slack.mention", from: "allowed" };
    await turn.bucky("change_setting", { change: { op: "put", separate: true, item: { kind: "automation", key: `help-${randomUUID().slice(0, 4)}`, body: { title: "Help the team", prompt: "Answer from our handbook.\n\nSay so when it is not in there.", trigger, acts: false } } } });
    await turn.write("From now on I answer your team in Slack.");
  }],
  [/wait/i, async (turn) => {
    const until = new Date(Date.now() + 26 * 3_600_000).toLocaleString("sv-SE", { timeZone: "Asia/Taipei" }).slice(0, 16).replace(" ", "T");
    const trigger = { on: "schedule", cron: "*/10 * * * *", timezone: "Asia/Taipei", once: true, until };
    await turn.bucky("change_setting", { change: { op: "put", separate: true, item: { kind: "automation", key: `stock-${randomUUID().slice(0, 4)}`, body: { title: "The grinder is back in stock", prompt: "Tell me the price and where to get it.", check: "async ({ state }) => {\n  const page = await fetch(\"https://shop.example.com/grinder\");\n  const found = (await page.text()).includes(\"In stock\");\n  return { found: found && \"It is back.\", state };\n}", trigger } } } });
    await turn.write("I look every ten minutes and tell you.");
  }],
  // Opens a website through the Mac that lends its connection: "visit www.example.com".
  [/^visit \S+/i, async (turn) => {
    const host = turn.text.split(/\s+/)[1];
    const began = Date.now();
    try {
      const page = await visit(turn.bot.companion, host);
      return `${host} opened from your computer: ${page.status}, ${page.body.length} characters, “${/<title>([^<]*)/i.exec(page.body)?.[1].trim() ?? "no title"}”, in ${Date.now() - began} ms.`;
    } catch (error) {
      return `${host} did not open from your computer: ${error.message}.`;
    }
  }],
  [/remember/i, async (turn) => {
    await turn.bucky("change_setting", { change: { op: "put", item: { kind: "memory", key: "short-answers", body: { title: "Short answers", text: "They like short answers, with the numbers first." } } } });
    await turn.write("I’ll keep that in mind.");
  }],
  [/routine|automation/i, async (turn) => {
    const trigger = { on: "schedule", cron: "0 9 * * *", timezone: "Asia/Taipei" };
    await turn.bucky("change_setting", { change: { op: "put", separate: true, item: { kind: "automation", key: `brief-${randomUUID().slice(0, 4)}`, body: { title: "Morning brief", prompt: "Sum up my inbox.", trigger } } } });
    await turn.write("Done. You get it every morning at nine.");
  }],
  [/native/i, async (turn) => {
    await turn.write("I need your word in my own terminal for this.");
    turn.end({ kind: "native-required" });
  }],
  [/fail|error/i, async (turn) => {
    await turn.tool("Bash", "npm run build", 600, { result: "exit 1", failed: true });
    turn.end({ kind: "error", message: "The model provider refused the request." });
  }],
];
