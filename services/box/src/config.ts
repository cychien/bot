// The box's configuration: ~/.agents/box/config.json on a project Sprite, written by services/sprites at provisioning
// and parsed once into a `BoxConfig`. Secrets are not in it: they are the Sprite service's environment.
//
//   { "sprite": "brew-site", "url": "https://http--brew-site--default--bot-979.sprites.app",
//     "project": { "name": "brew-site", "dir": "/home/sprite/brew-site" },
//     "desk": "wss://app.<domain>/v1/box/connect",
//     "tools": "https://tools.<account>.workers.dev/mcp",
//     "telemetry": "https://telemetry.<account>.workers.dev/otlp/v1/logs",
//     "gateway": "https://gateway.<domain>",
//     "claude": "claude",                                       (optional)
//     "codex": "codex",                                         (optional; left out of the harnesses when missing)
//     "modelAuth": { "kind": "gateway" },                       (optional; "subscription" by default)
//     "spriteEnv": "/.sprite/bin/sprite-env",                   (optional; no keep-awake lease without it)
//     "hold": { "graceS": 60, "processGraceS": 3600, "doorbellPort": 8080 } }   (optional, each field)
import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LandSpec } from "./land.ts";

/** How Claude Code authenticates. Switching between the owner's subscription and an API key is this value, nothing
 * else: `childEnv` enforces it on every spawn, so a stray key in the Sprite's environment can never silently take over a
 * subscription session (Claude Code ranks ANTHROPIC_AUTH_TOKEN and ANTHROPIC_API_KEY above CLAUDE_CODE_OAUTH_TOKEN). */
export type ModelAuth =
  /** CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`, in the service's environment. Every ANTHROPIC_* name is removed
   * from the child's environment. */
  | { kind: "subscription" }
  /** ANTHROPIC_API_KEY read from `keyEnv`; `baseUrl` (for example Cloudflare AI Gateway's Anthropic endpoint) when model
   * traffic should be metered and capped in dollars there. CLAUDE_CODE_OAUTH_TOKEN is removed. */
  | { kind: "api-key"; keyEnv: string; baseUrl: string | null }
  /** The gateway's model proxy: the box asks `GET /v1/machine/auth` for placeholders that carry only the bot token, and
   * the gateway swaps in the account's own sign-in. No model credential is on the machine. */
  | { kind: "gateway" };

/** When the box holds its link to the Desk and its Claude Code processes. The Sprite goes warm 17-50 s after it is idle
 * and keeps its processes; an idle `claude` holding connections to Anthropic was measured not to keep it awake. So
 * processes live long (`processGraceS`) and a follow-up needs no spawn, while the link hangs up `graceS` after the last
 * turn, and the Desk's doorbell (the Sprite's private URL routed to `doorbellPort`) wakes it for the next one. */
export interface Hold {
  graceS: number;
  processGraceS: number;
  doorbellPort: number;
  /** How long a background task may go without progress before it no longer keeps the Sprite awake. */
  stuckS: number;
}

export const DEFAULT_HOLD: Hold = { graceS: 60, processGraceS: 3600, doorbellPort: 8080, stuckS: 1800 };

export interface BoxConfig {
  /** This Sprite's name: the project's Sprite in the Desk, and the name of the bot token in BOT_TOKEN. */
  sprite: string;
  /** The URL of the Sprite's `http` service (this box's doorbell), reported in hello so the Desk can ring it. */
  url: URL;
  /** The bot this Sprite runs (its id in the client), and the folder its sessions run in. */
  project: { name: string; dir: string };
  /** wss://app.<domain>/v1/box/connect */
  desk: URL;
  /** https://tools.<account>.workers.dev/mcp */
  tools: URL;
  /** https://telemetry.<account>.workers.dev/otlp/v1/logs */
  telemetry: URL;
  /** The gateway's URL, for the skills' own gateway.py (BOT_GATEWAY_URL). */
  gateway: URL;
  /** The bot token, from BOT_TOKEN in the service's environment. One token authenticates the link, tools, telemetry,
   * and the skills' gateway calls. */
  botToken: string;
  claude: string;
  codex: string;
  modelAuth: ModelAuth;
  hold: Hold;
  /** The Sprite's guest CLI, for its keep-awake lease (awake.ts); null off a Sprite. */
  spriteEnv: string | null;
  /** ~/.agents/box: journal, logs. */
  home: string;
  /** The land CLI of the skills checkout this box runs from, so the box and the runner are one commit. */
  land: LandSpec;
  /** skit's command line, which brings the library this Sprite installed up to a saved commit. */
  skit: string[];
  /** The skills repository checkout this box runs from. */
  checkout: string;
}

/** The skit of the checkout this box runs from; BOX_SKIT names another for a local run. */
export function skitCommand(env: NodeJS.ProcessEnv): string[] {
  if (env.BOX_SKIT?.trim()) return [env.BOX_SKIT.trim()];
  return ["python3", fileURLToPath(new URL("../../../skit/skit.py", import.meta.url))];
}

export function landSpec(env: NodeJS.ProcessEnv, home: string): LandSpec {
  const script = fileURLToPath(new URL("../../../skills/shared/land/scripts/land.py", import.meta.url));
  const landHome = env.LAND_HOME?.trim() || join(home, "..", "land");
  return { command: ["python3", script], runnerJson: join(landHome, "runner.json") };
}

export class ConfigError extends Error {}

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const LOCAL = new Set(["127.0.0.1", "localhost", "[::1]"]);

type Fields = Record<string, unknown>;

function fields(value: unknown, where: string): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigError(`${where} must be an object`);
  return value as Fields;
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new ConfigError(`${where} must be a non-empty string`);
  return value.trim();
}

function name(value: unknown, where: string): string {
  const v = text(value, where);
  if (!NAME.test(v)) throw new ConfigError(`${where} must be lowercase letters, digits, and dashes`);
  return v;
}

/** https (wss for the Desk), or plain http (ws) only to this machine, for tests. */
function url(value: unknown, where: string, secure: "https:" | "wss:"): URL {
  let parsed: URL;
  try {
    parsed = new URL(text(value, where));
  } catch {
    throw new ConfigError(`${where} must be a URL`);
  }
  const plain = secure === "wss:" ? "ws:" : "http:";
  if (parsed.protocol === secure || (parsed.protocol === plain && LOCAL.has(parsed.hostname))) return parsed;
  throw new ConfigError(`${where} must be ${secure}//`);
}

function seconds(value: unknown, where: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw new ConfigError(`${where} must be a positive integer`);
  return value;
}

function modelAuth(value: unknown): ModelAuth {
  if (value === undefined) return { kind: "subscription" };
  const v = fields(value, "modelAuth");
  if (v.kind === "subscription") return { kind: "subscription" };
  if (v.kind === "gateway") return { kind: "gateway" };
  if (v.kind === "api-key") {
    const keyEnv = text(v.keyEnv, "modelAuth.keyEnv");
    if (!ENV_NAME.test(keyEnv)) throw new ConfigError("modelAuth.keyEnv must be an environment variable name");
    const baseUrl = v.baseUrl === undefined || v.baseUrl === null ? null : url(v.baseUrl, "modelAuth.baseUrl", "https:").href;
    return { kind: "api-key", keyEnv, baseUrl };
  }
  throw new ConfigError('modelAuth.kind must be "subscription", "api-key", or "gateway"');
}

export interface SpriteIdentity {
  sprite: string;
  url: URL;
  gateway: URL;
  spriteEnv: string | null;
}

/** Which Sprite this is, for a command that is not the daemon, which asks for no BOT_TOKEN in its environment. */
export function spriteIdentity(home: string): SpriteIdentity {
  const path = join(home, "config.json");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError(`cannot read ${path}: ${(error as Error).message}`);
  }
  const c = fields(raw, "config");
  return { sprite: name(c.sprite, "sprite"), url: url(c.url, "url", "https:"), gateway: url(c.gateway, "gateway", "https:"), spriteEnv: c.spriteEnv === undefined ? null : text(c.spriteEnv, "spriteEnv") };
}

/** Read and check the configuration, or throw ConfigError naming the field. Paths are made absolute; URLs must be
 * https (or http on 127.0.0.1 for tests), as the land runner's `safe_relay` requires. */
export function loadConfig(env: NodeJS.ProcessEnv, home: string): BoxConfig {
  const path = join(home, "config.json");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError(`cannot read ${path}: ${(error as Error).message}`);
  }
  const c = fields(raw, "config");
  const project = fields(c.project, "project");
  const dir = text(project.dir, "project.dir");
  const hold = c.hold === undefined ? {} : fields(c.hold, "hold");
  const botToken = env.BOT_TOKEN?.trim();
  if (!botToken) throw new ConfigError("BOT_TOKEN is not set in the service's environment");
  return {
    sprite: name(c.sprite, "sprite"),
    url: url(c.url, "url", "https:"),
    project: { name: name(project.name, "project.name"), dir: isAbsolute(dir) ? dir : resolve(home, dir) },
    desk: url(c.desk, "desk", "wss:"),
    tools: url(c.tools, "tools", "https:"),
    telemetry: url(c.telemetry, "telemetry", "https:"),
    gateway: url(c.gateway, "gateway", "https:"),
    botToken,
    claude: c.claude === undefined ? "claude" : text(c.claude, "claude"),
    codex: c.codex === undefined ? "codex" : text(c.codex, "codex"),
    modelAuth: modelAuth(c.modelAuth),
    spriteEnv: c.spriteEnv === undefined ? null : text(c.spriteEnv, "spriteEnv"),
    hold: {
      graceS: seconds(hold.graceS, "hold.graceS", DEFAULT_HOLD.graceS),
      processGraceS: seconds(hold.processGraceS, "hold.processGraceS", DEFAULT_HOLD.processGraceS),
      doorbellPort: seconds(hold.doorbellPort, "hold.doorbellPort", DEFAULT_HOLD.doorbellPort),
      stuckS: seconds(hold.stuckS, "hold.stuckS", DEFAULT_HOLD.stuckS),
    },
    home: resolve(home),
    land: landSpec(env, resolve(home)),
    skit: skitCommand(env),
    checkout: fileURLToPath(new URL("../../../", import.meta.url)),
  };
}
