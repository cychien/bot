// `node apps/apple/dev/server.mjs`: a whole Bucky for the Apple apps to talk to, on this machine alone. The chat Worker is
// the real one; the gateway is the one its specs use, and the bots follow the scripts in bot.mjs. The session is
// `cs_phone`. `--fresh` starts without the chats of the last run; `--port` moves it. `--web 5197` puts the web client on
// that port, for the pages the apps open in a browser, such as the sign-in. Ctrl-C stops it all.
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ScriptedBot } from "./bot.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const { values } = parseArgs({ options: { port: { type: "string", default: "8797" }, state: { type: "string", default: join(ROOT, ".wrangler/apple") }, fresh: { type: "boolean", default: false }, web: { type: "string" } } });
const api = `http://127.0.0.1:${values.port}`;
const origin = values.web ? `http://127.0.0.1:${values.web}` : api;
const session = { cookie: "__Host-session=cs_phone", origin };

/** Enough for the app to register. Nothing reaches Apple from here: `xcrun simctl push` stands in for it. */
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256", privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const vars = { APP_ORIGIN: origin, APNS_KEY: privateKey, APNS_KEY_ID: "DEVELOPERS", APNS_TEAM_ID: "NOBODYSTEAM" };

if (values.fresh) rmSync(values.state, { recursive: true, force: true });
const wrangler = spawn(
  join(ROOT, "services/chat/node_modules/.bin/wrangler"),
  ["dev", "-c", join(HERE, "chat.jsonc"), "-c", join(HERE, "gateway.jsonc"), "--ip", "127.0.0.1", "--port", values.port, "--inspector-port", String(Number(values.port) + 600), "--persist-to", values.state, ...Object.entries(vars).flatMap(([name, value]) => ["--var", `${name}:${value}`])],
  { cwd: HERE, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, WRANGLER_SEND_METRICS: "false", NO_COLOR: "1", CI: "1" } },
);
const web = values.web && spawn(
  join(ROOT, "services/chat/node_modules/.bin/vite"),
  ["web", "--config", "web/vite.config.ts", "--host", "127.0.0.1", "--port", values.web, "--strictPort"],
  { cwd: join(ROOT, "services/chat"), stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, BUCKY_DEV_API: api, BUCKY_DEV_GATEWAY: api, NO_COLOR: "1" } },
);
const bots = new Map();
const stop = () => {
  if (web) web.kill("SIGTERM");
  for (const bot of bots.values()) bot.stop();
  setTimeout(() => wrangler.kill("SIGTERM"), 300);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
wrangler.once("exit", (code) => process.exit(code ?? 0));

const isUp = () => fetch(`${origin}/v1/client/me`, { headers: session }).then((response) => response.ok, () => false);
while (!(await isUp())) await new Promise((later) => setTimeout(later, 300));

function run(bot, sprite, token, more = {}) {
  if (bots.has(bot)) return;
  bots.set(bot, new ScriptedBot({ origin, token, bot, sprite, ...more }));
  bots.get(bot).connect();
}

const now = Date.now();
run("brew-site", "brew-site", "bot-brew", {
  worktrees: [{ id: "w1", repo: "brew-site", name: "faster-home", branch: "feat/faster-home", session: "main:brew-site", usedAt: now, changes: 2, preview: { url: "https://example.com", at: now, until: now + 86_400_000 } }],
});
run("seo", "seo", "bot-seo");

/** Bots made in an app come up here, now and after a restart, and the two of the script get names. */
function watch(account, headers) {
  const socket = new WebSocket(`${origin.replace(/^http/, "ws")}/v1/client/connect`, { headers });
  const names = { "brew-site": "Test", seo: "Scout" };
  const failed = new Set();
  const look = (bot) => {
    if (names[bot.id] && bot.name === bot.id) socket.send(JSON.stringify({ t: "rename", bot: bot.id, name: names[bot.id] }));
    if (bot.state === "failed") failed.add(bot.id);
    // The gateway refuses the first computer of an "Unlucky" bot, so nothing may answer in its place.
    if (bot.state === "ready" || (bot.state === "making" && (failed.has(bot.id) || !/^unlucky/i.test(bot.name)))) run(bot.id, `bot-${bot.id}`, `bk1.k.${account}.${bot.id}.1.m`);
  };
  socket.onopen = () => socket.send(JSON.stringify({ t: "hello", since: null, timezone: "Asia/Taipei" }));
  socket.onmessage = ({ data }) => {
    if (data === "pong") return;
    const frame = JSON.parse(data);
    if (frame.t === "snapshot") frame.bots.forEach(look);
    if (frame.t === "made" || frame.kind === "bot") look(frame.bot);
  };
  socket.onclose = () => setTimeout(watch, 1000, account, headers);
}
watch("owner", session);
watch("anewcomeranewcom", { ...session, cookie: "__Host-session=cs2.anewcomeranewcom.phonephonephonephonephonephone22" });
console.log(`\nBucky for the Apple apps: ${origin}, session cs_phone, or cs2.anewcomeranewcom.phonephonephonephonephonephone22 for somebody new`);
