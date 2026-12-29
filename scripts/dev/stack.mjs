// `npm run dev` at the repo root: Bucky's whole stack on this machine, against the real services - Google sign-in,
// Sprites (bots fork from bot-template-dev, built with dev endpoints), ChatGPT and Claude, and Polar's sandbox when
// .dev.vars names it. The client runs on Vite with live reload; the gateway, chat, tools and telemetry Workers run under
// wrangler; a Cloudflare tunnel gives the bots on Sprites the dev-*.hirebucky.com names to reach them by. ChatGPT
// sign-ins leave through a local egress relay, as they leave through the one on Fly in production.
// Ctrl-C (or a SIGTERM to the process group) stops it all.
//
// Printed output names no URL but the client's: tools that open the dev server take the first one they see. The
// other servers log to .wrangler/dev/logs.
import { startConnectors } from "./connectors.mjs";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const SERVICES = join(ROOT, "services");
const STATE = join(ROOT, ".wrangler/dev");
const LOGS = join(STATE, "logs");

const WORKERS = {
  telemetry: { port: 8789, inspector: 9389 },
  gateway: { port: 8786, inspector: 9386 },
  chat: { port: 8787, inspector: 9387 },
  tools: { port: 8788, inspector: 9388 },
};
const EGRESS_PORT = 8785;
const APP_PORT = 5173;
const APP_ORIGIN = `http://127.0.0.1:${APP_PORT}`;
const PUBLIC_GATEWAY = "https://dev-gateway.hirebucky.com";
const SETTLED_MS = 60_000;

// What .dev.vars must name, by the service it reaches (.dev.vars.example says where each comes from).
const REQUIRED = {
  "Google sign-in": ["GOOGLE_SIGNIN_CLIENT_ID", "GOOGLE_SIGNIN_CLIENT_SECRET", "ADMIN_EMAILS"],
  Sprites: ["SPRITES_ORG", "SPRITES_TOKEN", "BOT_TEMPLATE"],
  "Cloudflare tunnel": ["CLOUDFLARE_TUNNEL_TOKEN"],
};
const CHAT_VARS = ["SPRITES_ORG", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"];

const children = new Set();
let stopping = false;

function fail(message) {
  console.error(`\n${message}`);
  stop(1);
}

function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
  const hard = setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
    process.exit(code);
  }, 5000);
  hard.unref();
  const wait = () => (children.size ? setTimeout(wait, 100) : process.exit(code));
  wait();
}

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

function readDotenv(file) {
  if (!existsSync(file)) return {};
  const vars = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && m[2]) vars[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return vars;
}

function writeDotenv(file, vars) {
  writeFileSync(file, Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
}

/** Random keys made once per state folder, so what the stack sealed and signed stays readable across restarts. */
function stackKeys() {
  const file = join(STATE, "keys.json");
  if (existsSync(file)) {
    const { KEK, STATE_KEY, TOKEN_KEYS } = JSON.parse(readFileSync(file, "utf8"));
    return { KEK, STATE_KEY, TOKEN_KEYS };
  }
  const key = () => randomBytes(32).toString("base64url");
  const keys = { KEK: key(), STATE_KEY: key(), TOKEN_KEYS: `dev:${key()}` };
  writeFileSync(file, JSON.stringify(keys, null, 2), { mode: 0o600 });
  return keys;
}

function portTaken(port) {
  return new Promise((done) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => (socket.destroy(), done(true)));
    socket.once("error", () => done(false));
  });
}

async function answers(port, deadline) {
  while (Date.now() < deadline) {
    if (stopping) return false;
    try {
      await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) });
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  return false;
}

/** A server whose output goes to its log. One that ends soon after its start ends the stack. A later end is a crash, as
 * wrangler's when this Mac wakes and its processes clear away each other's stale entries, so it starts again. */
function serve(name, command, args, options, again = false) {
  const startedAt = Date.now();
  const log = openSync(join(LOGS, `${name}.log`), again ? "a" : "w");
  const child = spawn(command, args, { ...options, stdio: options.stdio ?? ["ignore", log, log] });
  closeSync(log);
  children.add(child);
  child.once("exit", (code, signal) => {
    children.delete(child);
    if (stopping) return;
    const ended = `${name} exited (${signal ?? `code ${code}`}); see .wrangler/dev/logs/${name}.log`;
    if (Date.now() - startedAt < SETTLED_MS) return fail(ended);
    console.error(`\n${ended}. Starting it again.`);
    serve(name, command, args, options, true);
  });
  return child;
}

const wrangler = (service) => join(SERVICES, service, "node_modules/.bin/wrangler");
const quiet = { ...process.env, WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" };

function migrate(service, database) {
  const done = spawnSync(wrangler(service), ["d1", "migrations", "apply", database, "--local", "-c", join(HERE, `${service}.jsonc`), "--persist-to", STATE], {
    cwd: join(SERVICES, service),
    env: quiet,
    encoding: "utf8",
  });
  writeFileSync(join(LOGS, `${service}-migrations.log`), `${done.stdout}${done.stderr}`);
  return done.status === 0;
}

async function main() {
  for (const service of Object.keys(WORKERS)) {
    if (!existsSync(wrangler(service))) return fail(`Run npm install in services/${service} first.`);
  }
  if (spawnSync("cloudflared", ["--version"]).status !== 0) return fail("Install cloudflared first (brew install cloudflared).");

  const local = readDotenv(join(ROOT, ".dev.vars"));
  const missing = Object.entries(REQUIRED)
    .map(([service, names]) => [service, names.filter((name) => !local[name])])
    .filter(([, names]) => names.length);
  if (missing.length) {
    return fail(`.dev.vars is missing what these services need (see .dev.vars.example):\n${missing.map(([service, names]) => `  ${service}: ${names.join(", ")}`).join("\n")}`);
  }
  const ports = Object.entries(WORKERS).flatMap(([name, w]) => [[name, w.port], [`${name} inspector`, w.inspector]]);
  for (const [name, port] of [...ports, ["egress relay", EGRESS_PORT], ["client", APP_PORT]]) {
    if (await portTaken(port)) return fail(`Port ${port} (${name}) is in use; another dev stack may be running.`);
  }
  mkdirSync(LOGS, { recursive: true });

  const { CLOUDFLARE_TUNNEL_TOKEN, ...gatewayVars } = local;
  const connectors = await startConnectors();
  const relaySecret = randomBytes(32).toString("base64url");
  writeDotenv(join(STATE, "gateway.env"), {
    ...gatewayVars,
    CUSTOM_CONNECTOR_EGRESS: "development",
    CONNECTOR_DEV_PORT: connectors.port,
    CONNECTOR_DEV_TOKEN: connectors.token,
    ...stackKeys(),
    APP_ORIGIN,
    GATEWAY_ORIGIN: `http://127.0.0.1:${WORKERS.gateway.port}`,
    SLACK_CALLBACK_ORIGIN: PUBLIC_GATEWAY,
    BOT_TEMPLATE_SPRITE: "bot-template-dev",
    EGRESS_RELAY_URL: `http://127.0.0.1:${EGRESS_PORT}`,
    EGRESS_RELAY_SECRET: relaySecret,
  });
  writeDotenv(join(STATE, "chat.env"), {
    ...Object.fromEntries(CHAT_VARS.filter((name) => local[name]).map((name) => [name, local[name]])),
    APP_ORIGIN,
    GATEWAY_ORIGIN: PUBLIC_GATEWAY,
    SIGNIN_RETURN_ORIGINS: "http://127.0.0.1:*",
  });
  writeDotenv(join(STATE, "none.env"), {});

  const unset = ["POLAR_TOKEN", "POLAR_PLUS_PRODUCT", "POLAR_WEBHOOK_SECRET"].filter((name) => !local[name]);
  const billing = unset.length ? `billing off (no ${unset.join(", ")})` : "Polar sandbox billing";
  console.log(`== Bucky dev stack: owned by ${local.ADMIN_EMAILS}, bots on Sprites org ${local.SPRITES_ORG} from bot-template-dev ${local.BOT_TEMPLATE}, ${billing}`);
  if (!migrate("gateway", "directory") || !migrate("telemetry", "telemetry")) return fail("A migration failed; see .wrangler/dev/logs/*-migrations.log");

  serve("tunnel", "cloudflared", ["tunnel", "--no-autoupdate", "run"], { env: { ...process.env, TUNNEL_TOKEN: CLOUDFLARE_TUNNEL_TOKEN } });
  serve("egress", process.execPath, [join(SERVICES, "egress/src/main.ts")], { env: { ...process.env, RELAY_SECRET: relaySecret, PORT: String(EGRESS_PORT) } });
  for (const [service, { port, inspector }] of Object.entries(WORKERS)) {
    const envFile = join(STATE, { gateway: "gateway.env", chat: "chat.env" }[service] ?? "none.env");
    const args = ["dev", "-c", join(HERE, `${service}.jsonc`), "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(inspector)];
    serve(service, wrangler(service), [...args, "--persist-to", STATE, "--env-file", envFile, "--show-interactive-dev-session=false"], { cwd: join(SERVICES, service), env: quiet });
  }

  const deadline = Date.now() + 90_000;
  for (const [service, port] of [...Object.entries(WORKERS).map(([name, w]) => [name, w.port]), ["egress", EGRESS_PORT]]) {
    if (!(await answers(port, deadline))) return fail(`${service} did not come up; see .wrangler/dev/logs/${service}.log`);
  }
  console.log("== Workers are up; starting the client");
  serve("client", join(SERVICES, "chat/node_modules/.bin/vite"), ["web", "--host", "127.0.0.1", "--port", String(APP_PORT), "--strictPort"], {
    cwd: join(SERVICES, "chat"),
    env: { ...process.env, BUCKY_DEV_API: `http://127.0.0.1:${WORKERS.chat.port}`, BUCKY_DEV_GATEWAY: `http://127.0.0.1:${WORKERS.gateway.port}` },
    stdio: "inherit",
  });
}

main().catch((error) => fail(error instanceof Error ? error.stack : String(error)));
