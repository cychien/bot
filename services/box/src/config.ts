// The box's configuration: ~/.agents/box/config.json on a project Sprite, written by services/sprites at provisioning
// and parsed once into a `BoxConfig`. Secrets are not in it: they are the Sprite service's environment.

/** How Claude Code authenticates. Switching between the owner's subscription and an API key is this value, nothing
 * else: `childEnv` enforces it on every spawn, so a stray key in the Sprite's environment can never silently take over a
 * subscription session (Claude Code ranks ANTHROPIC_AUTH_TOKEN and ANTHROPIC_API_KEY above CLAUDE_CODE_OAUTH_TOKEN). */
export type ModelAuth =
  /** CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`, in the service's environment. Every ANTHROPIC_* credential and
   * base URL is removed from the child's environment. */
  | { kind: "subscription" }
  /** ANTHROPIC_API_KEY read from `keyEnv`; `baseUrl` (for example Cloudflare AI Gateway's Anthropic endpoint) when model
   * traffic should be metered and capped in dollars there. CLAUDE_CODE_OAUTH_TOKEN is removed. */
  | { kind: "api-key"; keyEnv: string; baseUrl: string | null };

/** When the box holds its link to the Desk and its Claude Code processes. The Sprite goes warm 17-50 s after it is idle
 * and keeps its processes; an idle `claude` holding connections to Anthropic was measured not to keep it awake. So
 * processes live long (`processGraceS`) and a follow-up needs no spawn, while the link hangs up `graceS` after the last
 * turn, and the Desk's doorbell (the Sprite's private URL routed to `doorbellPort`) wakes it for the next one. */
export interface Hold {
  graceS: number;
  processGraceS: number;
  doorbellPort: number;
}

export interface BoxConfig {
  /** This Sprite's name: the project's Sprite in the Desk, and the name of the bot token in BOT_TOKEN. */
  sprite: string;
  /** The Sprite's own HTTP URL, reported in hello so the Desk can ring it. */
  url: URL;
  /** The project this Sprite holds, and the folder its sessions run in. */
  project: { name: string; dir: string };
  /** wss://chat.<account>.workers.dev/v1/box/connect */
  desk: URL;
  /** https://tools.<account>.workers.dev/mcp */
  tools: URL;
  /** https://telemetry.<account>.workers.dev/otlp/v1/logs */
  telemetry: URL;
  /** The gateway's URL, for the skills' own gateway.py (SKILLS_GATEWAY_URL). */
  gateway: URL;
  /** The bot token, from BOT_TOKEN in the service's environment. One token authenticates the link, tools, telemetry,
   * and the skills' gateway calls. */
  botToken: string;
  claude: string;
  modelAuth: ModelAuth;
  hold: Hold;
  /** ~/.agents/box: journal, logs. */
  home: string;
}

export class ConfigError extends Error {}

/** Read and check the configuration, or throw ConfigError naming the field. Paths are made absolute; URLs must be
 * https (or http on 127.0.0.1 for tests), as the land runner's `safe_relay` requires. */
export function loadConfig(env: NodeJS.ProcessEnv, home: string): BoxConfig {
  throw new Error("not implemented");
}
