// The box's configuration: ~/.agents/box/config.json, parsed once into a `BoxConfig`. The only file that differs
// between the laptop (phase 1) and the cloud box (phase 2): `hold` and, for the cloud box, `modelAuth`'s token source.

/** How Claude Code authenticates. Switching between the owner's subscription and an API key is this value, nothing
 * else: `childEnv` enforces it on every spawn, so a stray key in the box's environment can never silently take over a
 * subscription session (Claude Code ranks ANTHROPIC_AUTH_TOKEN and ANTHROPIC_API_KEY above CLAUDE_CODE_OAUTH_TOKEN). */
export type ModelAuth =
  /** CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token` in the box's environment (cloud), or the keychain login from
   * `/login` (laptop). Every ANTHROPIC_* credential and base URL is removed from the child's environment. */
  | { kind: "subscription" }
  /** ANTHROPIC_API_KEY read from `keyEnv`; `baseUrl` (for example Cloudflare AI Gateway's Anthropic endpoint) when model
   * traffic should be metered and capped in dollars there. CLAUDE_CODE_OAUTH_TOKEN is removed. */
  | { kind: "api-key"; keyEnv: string; baseUrl: string | null };

/** When the box holds its link to the Desk and keeps Claude Code processes warm. */
export type Hold =
  /** The laptop: dial whenever the daemon runs; a session's process stays for `hotS` after its last turn. */
  | { kind: "always"; hotS: number }
  /** A Sprite: dial when the doorbell rings or work exists; hang up `graceS` after the last turn, because any open TCP
   * connection keeps a Sprite awake and billed. About 30 s later the Sprite goes warm, which keeps its processes and
   * wakes in 0.1-0.5 s, so a session's Claude Code process survives a short sleep and its next turn needs no spawn.
   * `processGraceS` ends idle processes; it is the knob to measure: an idle Claude Code process that holds a keep-alive
   * connection would keep the Sprite awake, and then it must be at most `graceS`. The doorbell is the Sprite's own
   * private URL routed to `port`; Fly authenticates it, so the box checks nothing. */
  | { kind: "while-busy"; graceS: number; processGraceS: number; doorbell: { port: number } };

export interface BoxConfig {
  /** This box's name in the bot's BOXES. */
  name: string;
  /** wss://chat.<account>.workers.dev/v1/box/connect */
  desk: URL;
  /** https://tools.<account>.workers.dev/mcp */
  tools: URL;
  /** The machine's gateway connection, shared with the Python skills: SKILLS_GATEWAY_URL and SKILLS_GATEWAY_TOKEN, or
   * ~/.agents/gateway/config.json. One token per machine authenticates the link, the tools, and telemetry. */
  gateway: { url: URL; token: string };
  claude: string;
  /** Claude Code sessions at once (1..8); the Desk's BOXES entry for this box says the same. */
  slots: number;
  /** Names the owner picks with /ws, to folders on this box. A name the Desk sends that is not here fails the turn. */
  workspaces: Readonly<Record<string, string>>;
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
