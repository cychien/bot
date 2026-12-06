// Claude Code at the boundary: how a session's process is started (argv, environment, working folder), what is written
// to its stdin, and how its stream-json output becomes frames for the Desk. Every function here is pure; supervisor.ts
// owns the processes.
//
// One process per hot session: `claude -p --input-format stream-json --output-format stream-json`, fed one owner
// message at a time on stdin. A follow-up while the process lives costs no spawn; after the hold it ends, and the next
// turn spawns `--resume <id>` (about 0.65 s to init, as a new session). The CLI is spawned directly, not through the
// Agent SDK: same process, same settings and hooks (hook-runtime's rule sets apply to these sessions as to any other),
// one dependency fewer.
import type { BoxFrame, SessionRef, Step, TurnId, TurnUsage } from "../../chat/src/wire.ts";
import type { BoxConfig, ModelAuth } from "./config.ts";

export interface SpawnSpec {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
}

/** The process for `session`, in the project's folder: started fresh (`--session-id`) or resumed (`--resume`), per
 * the box's own journal.
 *
 *   [claude, -p, --input-format, stream-json, --output-format, stream-json, --verbose, --replay-user-messages,
 *    --session-id | --resume, <id>, --mcp-config, <mcpConfig(...)>]
 *
 * No --model, --permission-mode, or --max-turns: the Sprite's ~/.claude/settings.json, written at provisioning in place
 * of Fly's, decides those. No AUTORUN_BOUNDARY_PID: that marks a session as an experiment in telemetry. */
export function spawnSpec(config: BoxConfig, session: SessionRef, resume: boolean, base: NodeJS.ProcessEnv): SpawnSpec {
  throw new Error("not implemented");
}

/** tools as this session's MCP server: the bot token, read from the environment by Claude Code's own `${VAR}`
 * expansion so it is not written into the file, and this session's id, so tools finds the session's executions again
 * after a resume. */
export function mcpConfig(config: BoxConfig, session: string): string {
  // JSON.stringify({ mcpServers: { tools: { type: "http", url: config.tools.href,
  //   headers: { Authorization: "Bearer ${BOT_TOKEN}", "X-Session": session } } } })
  throw new Error("not implemented");
}

/** The child's environment: `base`, then the model auth enforced, then telemetry and the gateway connection. The bot
 * token passes through (tools and the skills read it); nothing else of the service's secrets is added.
 *
 *   subscription: delete ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL, ANTHROPIC_CUSTOM_HEADERS, apiKeyHelper
 *                 is the settings file's business (left alone)
 *   api-key:      ANTHROPIC_API_KEY = base[keyEnv] (missing -> throw); delete CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_AUTH_TOKEN;
 *                 ANTHROPIC_BASE_URL = baseUrl when set */
export function childEnv(base: NodeJS.ProcessEnv, auth: ModelAuth, config: BoxConfig): Record<string, string> {
  throw new Error("not implemented");
}

/** Claude Code's native OpenTelemetry, into telemetry's OTLP route: `claude_code.api_request` rows land in the typed
 * columns (model, cost_usd, input_tokens, output_tokens, session) that were built for them. Logs only: telemetry has no
 * metrics route.
 *
 *   CLAUDE_CODE_ENABLE_TELEMETRY=1, OTEL_LOGS_EXPORTER=otlp, OTEL_METRICS_EXPORTER=none,
 *   OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=<config.telemetry>,
 *   OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer <bot token>, OTEL_LOGS_EXPORT_INTERVAL=10000,
 *   SKILLS_GATEWAY_URL (for the skills' own gateway.py, which reads BOT_TOKEN), MCP_TOOL_TIMEOUT=180000,
 *   MCP_DISCOVERY_CACHE=1 (start with the cached tool list instead of waiting on the MCP handshake) */
export function telemetryEnv(config: BoxConfig): Record<string, string> {
  throw new Error("not implemented");
}

/** One owner message as a stream-json input line. */
export function userLine(text: string): string {
  // JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n"
  throw new Error("not implemented");
}

/** The subset of Claude Code's stream-json output the box reads. Everything else is skipped. */
export type StreamMessage =
  | { type: "system"; subtype: "init"; session_id: string }
  /** With --replay-user-messages, the owner's message echoed back: Claude Code took the turn. */
  | { type: "user"; isReplay: true }
  | { type: "assistant"; content: readonly ContentBlock[] }
  | {
      type: "result";
      isError: boolean;
      subtype: string;
      result: string;
      totalCostUsd: number;
      usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number };
      durationMs: number;
    };

export type ContentBlock = { type: "text"; text: string } | { type: "tool_use"; name: string; input: unknown };

/** One stdout line, parsed and narrowed, or null for a line the box does not read. */
export function parseLine(line: string): StreamMessage | null {
  throw new Error("not implemented");
}

/** What the box knows about a process's output so far: which turn it is on, and the cumulative totals at the previous
 * result (a process's results are cumulative, and a resumed one starts from earlier turns' totals). */
export interface Reading {
  turn: TurnId | null;
  started: boolean;
  totals: { usd: number; input: number; output: number; cacheRead: number; cacheCreation: number } | null;
}

/** A turn's frame before the journal numbers it: everything the box says about a turn. */
export type Emit =
  | Omit<Extract<BoxFrame, { t: "accepted" }>, "seq">
  | Omit<Extract<BoxFrame, { t: "started" }>, "seq">
  | Extract<BoxFrame, { t: "progress" }>
  | Omit<Extract<BoxFrame, { t: "finished" }>, "seq">;

/** The frames one message yields, and the reading after it:
 *   user replay (first of the turn)  -> started
 *   assistant                       -> progress (text cut to 300 chars, tool_use -> { name, summary(input) })
 *   result                          -> finished { outcome: done | error | limited (LIMIT matches result text)
 *                                       | in-terminal (inTerminal(result text)), reply: result,
 *                                       usage: turnUsage(totals before, after) }; turn cleared */
export function translate(message: StreamMessage, reading: Reading, session: string, now: number): { emits: Emit[]; reading: Reading } {
  throw new Error("not implemented");
}

/** A tool call in a few words, never its arguments' contents: `Edit plan.md`, `Bash git status`, `tools.run`. */
export function summary(name: string, input: unknown): Step {
  throw new Error("not implemented");
}

/** This turn's usage: the difference between the cumulative totals after and before it. */
export function turnUsage(before: Reading["totals"], after: NonNullable<Reading["totals"]>, durationMs: number): TurnUsage {
  throw new Error("not implemented");
}

/** The land runner's usage-limit pattern (runner.py LIMIT), plus the reset time when the message names one. */
export const LIMIT =
  /you(?:'|’)ve (?:hit|reached) your [^\n]{0,40}?limit|you(?:'|’)re out of (?:usage )?credits|usage limit reached|limit resets at/i;

/** Whether Claude Code refused the session because it is already open in another process on this Sprite (the owner's
 * terminal through `fly sprites console` or SSH). The CLI's wording is matched once measured on a Sprite. */
export function inTerminal(text: string): boolean {
  throw new Error("not implemented");
}

export function limitResetsAt(text: string, now: number): number | null {
  throw new Error("not implemented");
}
