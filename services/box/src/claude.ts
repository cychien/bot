// Claude Code at the boundary: how a session's process is started (argv, environment, working folder), what is written
// to its stdin, and how its stream-json output becomes frames for the Desk. Every function here is pure; supervisor.ts
// owns the processes.
//
// One process per hot session: `claude -p --input-format stream-json --output-format stream-json`, fed one owner
// message at a time on stdin. A follow-up while the process lives costs no spawn; after the hold it ends, and the next
// turn spawns `--resume <id>` (about 0.65 s to init, as a new session). The CLI is spawned directly, not through the
// Agent SDK: same process, same settings and hooks (hook-runtime's rule sets apply to these sessions as to any other),
// one dependency fewer.
import { basename } from "node:path";
import type { UserBlock } from "./attachments.ts";
import { type BoxFrame, DEFAULT_MODEL, DETAIL_LIMIT, type ModelChoice, type ModelOption, type Outcome, effortValue, models, type SessionRef, type Step, type TurnId, type TurnUsage, cut } from "../../chat/src/wire.ts";
import type { BoxConfig, ModelAuth } from "./config.ts";
import type { MachineAuth } from "./machineauth.ts";
import { CHAT_TOOL_MS, type OwnerChannel, SECRET_ENV } from "./owner.ts";
import { homedir } from "node:os";
import { botHome, claudeArgs } from "./home.ts";

export interface SpawnSpec {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
}

/** The process for `session`, in the project's folder: started fresh (`--session-id`) or resumed (`--resume`), per
 * the box's own journal.
 *
 * `--model` and `--effort` only as the owner chose them; otherwise, and for --permission-mode and --max-turns, the
 * Sprite's ~/.claude/settings.json decides. No AUTORUN_BOUNDARY_PID: that marks a session as an experiment in telemetry. */
export function spawnSpec(
  config: BoxConfig,
  session: SessionRef,
  resume: boolean,
  base: NodeJS.ProcessEnv,
  owner: OwnerChannel | null = null,
  choice: ModelChoice = NO_CHOICE,
  machine: MachineAuth | null = null,
): SpawnSpec {
  return {
    argv: [
      config.claude,
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--replay-user-messages",
      "--include-partial-messages",
      resume ? "--resume" : "--session-id",
      session.id,
      "--mcp-config",
      mcpConfig(config, session.id, owner),
      ...claudeArgs(botHome(base.HOME ?? homedir()), !!owner),
      ...choiceArgs(choice),
    ],
    env: { ...childEnv(base, config.modelAuth, config, machine), ...(owner ? { [SECRET_ENV]: owner.secret } : {}) },
    cwd: config.project.dir,
  };
}

/** tools as this session's MCP server: the bot token, read from the environment by Claude Code's own `${VAR}`
 * expansion so it is not written into the argument list, and this session's id, so tools finds the session's
 * executions again after a resume. And the box's own `chat` and `bucky` servers, the same way, when they run. */
export function mcpConfig(config: BoxConfig, session: string, owner: OwnerChannel | null = null): string {
  return JSON.stringify({
    mcpServers: {
      tools: { type: "http", url: config.tools.href, headers: { Authorization: "Bearer ${BOT_TOKEN}", "X-Session": session } },
      ...(owner
        ? {
            chat: { type: "http", url: `${owner.url}/mcp/${session}`, headers: { Authorization: `Bearer \${${SECRET_ENV}}` }, timeout: CHAT_TOOL_MS },
            bucky: { type: "http", url: `${owner.url}/bucky/${session}`, headers: { Authorization: `Bearer \${${SECRET_ENV}}` } },
          }
        : {}),
    },
  });
}

/** Provider switches and credentials Claude Code reads (as of 2.1.337) that would move a session off its configured
 * model auth. Every ANTHROPIC_* name is removed as well: credentials, base URLs, headers, and model overrides alike. */
const OTHER_ROUTES = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_GATEWAY",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  "CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH",
  "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH",
  "CLAUDE_CODE_SKIP_MANTLE_AUTH",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_GATEWAY_TOKEN",
  "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
] as const;

const SUBSCRIPTION_CREDENTIALS = ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN"] as const;

export class AuthError extends Error {}

/** The harness receives the configured sign-in and the local endpoints for telemetry and tools. */
export function childEnv(base: NodeJS.ProcessEnv, auth: ModelAuth, config: BoxConfig, machine: MachineAuth | null = null): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) if (value !== undefined) env[key] = value;
  delete env.AUTORUN_BOUNDARY_PID;
  // Its own timers stop when the machine sleeps; later work is a Bucky automation.
  env.CLAUDE_CODE_DISABLE_CRON = "1";
  // It asks the model to say what it is doing after every few silent tool calls. The chat shows that anyway, and 0 is no
  // off switch.
  env.CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS = "1000000";
  if (auth.kind === "native") return { ...env, BOT_GATEWAY_URL: config.gateway.href.replace(/\/$/, ""), BOT_TOKEN: config.botToken };
  for (const key of [...OTHER_ROUTES, ...Object.keys(env).filter((key) => key.startsWith("ANTHROPIC_"))]) delete env[key];
  if (auth.kind === "api-key") {
    const key = base[auth.keyEnv];
    if (!key) throw new AuthError(`modelAuth is api-key but ${auth.keyEnv} is not set`);
    for (const key of SUBSCRIPTION_CREDENTIALS) delete env[key];
    env.ANTHROPIC_API_KEY = key;
    if (auth.baseUrl) env.ANTHROPIC_BASE_URL = auth.baseUrl;
  }
  if (auth.kind === "gateway") {
    for (const key of SUBSCRIPTION_CREDENTIALS) delete env[key];
    if (!machine) throw new AuthError("The gateway has not said how this bot signs in to Claude yet. Send the message again in a moment.");
    if (!machine.claude) throw new AuthError("This bot has no Claude sign-in. Add one in the app's account settings, then send the message again.");
    Object.assign(env, machine.claude.env, machine.git);
  }
  return { ...env, ...telemetryEnv(config), BOT_TOKEN: config.botToken };
}

/** Claude Code's native OpenTelemetry, into telemetry's OTLP route: `claude_code.api_request` rows land in the typed
 * columns (model, cost_usd, input_tokens, output_tokens, session) that were built for them. Logs only. */
export function telemetryEnv(config: BoxConfig): Record<string, string> {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_METRICS_EXPORTER: "none",
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json",
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: config.telemetry.href,
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${config.botToken}`,
    OTEL_LOGS_EXPORT_INTERVAL: "10000",
    BOT_GATEWAY_URL: config.gateway.href.replace(/\/$/, ""),
  };
}

/** One owner message as a stream-json input line. `uuid` names it, so its replay can be told from any other. */
export function userLine(content: string | UserBlock[], uuid?: string): string {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  return JSON.stringify({ type: "user", ...(uuid ? { uuid } : {}), message: { role: "user", content: blocks } }) + "\n";
}

export const NO_CHOICE: ModelChoice = { model: null, effort: null };

/** A request of the box's own, whose answer carries the same `id`. */
export function controlLine(request: Record<string, unknown>, id: string = crypto.randomUUID()): string {
  return JSON.stringify({ type: "control_request", request_id: id, request }) + "\n";
}

/** Asks Claude Code what it offers, its models among them: answered by a `control_response` that parseLine reads. */
export const INITIALIZE_LINE = controlLine({ subtype: "initialize" });

/** Ends the turn in flight and hands back a message queued behind it. */
export const INTERRUPT_LINE = controlLine({ subtype: "interrupt", cancel_queued: true });

/** Ends the turn in flight for the messages queued behind it, which run as the next one. With none queued it changes
 * nothing. */
export const SEND_NOW_LINE = controlLine({ subtype: "interrupt", send_now: true });

function selectedModel(model: string | null): string | null {
  return model === DEFAULT_MODEL ? null : model;
}

export function choiceArgs(choice: ModelChoice): string[] {
  const model = selectedModel(choice.model);
  return [...(model === null ? [] : ["--model", model]), ...(choice.effort === null ? [] : ["--effort", choice.effort])];
}

export function choiceLines(from: ModelChoice, to: ModelChoice, id?: string): string {
  const model = selectedModel(to.model);
  return (
    (selectedModel(from.model) === model ? "" : controlLine(model === null ? { subtype: "set_model" } : { subtype: "set_model", model }, id)) +
    (from.effort === to.effort ? "" : controlLine({ subtype: "apply_flag_settings", settings: { effortLevel: to.effort } }))
  );
}

/** The subset of Claude Code's stream-json output the box reads. Everything else is skipped. */
export type StreamMessage =
  /** `commands` are the slash commands the owner can type here (Claude Code's own, terminal-only ones left out), and
   * `skills` the ones of them that are skills. */
  | { type: "system"; subtype: "init"; session_id: string; commands: string[]; skills: string[] }
  /** The answer to INITIALIZE_LINE: the models `/model` offers. */
  | { type: "models"; models: ModelOption[] }
  /** Any other answer to a control request the box wrote, by its id. `cut`: the turn in flight ends for the messages
   * queued behind it. */
  | { type: "control"; id: string | null; cut: boolean; failed: boolean }
  | { type: "host-request"; id: string }
  /** Claude Code took up the message written under `uuid`: a turn begins with it, or one that runs reads it between two
   * tool calls. */
  | { type: "read"; uuid: string }
  /** With --replay-user-messages, the owner's message echoed back. A turn's own waits for the model's first words. */
  | { type: "user"; isReplay: true; uuid: string | null }
  /** What one of Claude Code's own commands told the owner, which the result of its turn can leave out. */
  | { type: "printed"; text: string }
  /** Claude Code summarizes the conversation so far to free up context: under `id` while it does, null once it is over. */
  | { type: "compacting"; id: string | null; failed: boolean }
  /** Tool calls' outputs, which Claude Code hands the model as a user message. */
  | { type: "results"; results: { id: string; text: string; failed: boolean }[] }
  /** `subagent`: a background subagent's message, which streams while the lead may be idle. */
  | { type: "assistant"; content: readonly ContentBlock[]; subagent: boolean; messageId?: string }
  /** The background tasks the lead started that still run, all of them each time the set changes. */
  | { type: "tasks"; tasks: string[] }
  /** The running command has run long enough that it can go on in the background. */
  | { type: "movable" }
  /** One of the lead's background tasks started: `toolUseId` names the tool call that started it. */
  | { type: "task"; id: string; toolUseId: string | null }
  /** A background subagent reported progress. */
  | { type: "task_progress" }
  /** With --include-partial-messages: a new assistant message starts, or its text grows by `text`. */
  | { type: "partial"; start: true }
  | { type: "partial"; start: false; text: string }
  | {
      type: "result";
      isError: boolean;
      subtype: string;
      result: string;
      totalCostUsd: number;
      usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number };
      durationMs: number;
      /** The end of a turn Claude Code started itself, when a background task ended. */
      own: boolean;
    };

export type ContentBlock = { type: "text"; text: string } | { type: "tool_use"; id: string | null; name: string; input: unknown };

type Fields = Record<string, unknown>;

function object(value: unknown): Fields | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : null;
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** One stdout line, parsed and narrowed, or null for a line the box does not read. */
export function parseLine(line: string): StreamMessage | null {
  let m: Fields | null;
  try {
    m = object(JSON.parse(line));
  } catch {
    return null;
  }
  if (!m) return null;
  if (m.type === "system" && m.subtype === "init" && typeof m.session_id === "string") {
    const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    const terminal = new Set(names(m.terminal_slash_commands));
    const commands = names(m.slash_commands).filter((c) => !terminal.has(c) && !c.startsWith("_"));
    return { type: "system", subtype: "init", session_id: m.session_id, commands, skills: names(m.skills) };
  }
  if (m.type === "system" && m.subtype === "background_tasks_changed" && Array.isArray(m.tasks)) {
    return { type: "tasks", tasks: m.tasks.flatMap((t) => (typeof object(t)?.task_id === "string" ? [object(t)!.task_id as string] : [])) };
  }
  if (m.type === "system" && m.subtype === "task_started" && typeof m.task_id === "string" && m.is_backgrounded === true && m.owned_by_subagent !== true) {
    return { type: "task", id: m.task_id, toolUseId: typeof m.tool_use_id === "string" ? m.tool_use_id : null };
  }
  if (m.type === "system" && m.subtype === "task_started" && m.task_type === "local_bash" && m.owned_by_subagent !== true) return { type: "movable" };
  if (m.type === "system" && m.subtype === "task_progress") return { type: "task_progress" };
  if (m.type === "system" && m.subtype === "status" && (m.status === "compacting" || m.status === null)) {
    return { type: "compacting", id: m.status === null ? null : String(m.uuid), failed: m.compact_result === "failed" };
  }
  if (m.type === "control_request" && typeof m.request_id === "string" && object(m.request)) {
    return { type: "host-request", id: m.request_id };
  }
  if (m.type === "control_response") {
    const response = object(m.response);
    const answer = object(response?.response);
    const offered = Array.isArray(answer?.models) ? models(answer.models.map(modelOption)) : null;
    if (offered) return { type: "models", models: offered };
    return { type: "control", id: typeof response?.request_id === "string" ? response.request_id : null, cut: answer?.send_now === "stopped", failed: response?.subtype === "error" };
  }
  if (m.type === "command_lifecycle") return m.state === "started" && typeof m.command_uuid === "string" ? { type: "read", uuid: m.command_uuid } : null;
  if (m.type === "user") {
    const content = object(m.message)?.content;
    const printed = typeof content === "string" ? /^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/.exec(content)?.[1]?.trim() : undefined;
    if (printed) return { type: "printed", text: printed };
    if (m.isReplay === true) return { type: "user", isReplay: true, uuid: typeof m.uuid === "string" ? m.uuid : null };
    if (!Array.isArray(content)) return null;
    const results = content.flatMap((raw) => {
      const b = object(raw);
      return b?.type === "tool_result" && typeof b.tool_use_id === "string" ? [{ id: b.tool_use_id, text: resultText(b.content), failed: b.is_error === true }] : [];
    });
    return results.length ? { type: "results", results } : null;
  }
  if (m.type === "assistant") {
    // Claude Code's own words on a request that failed, which the result repeats when they end the turn.
    if (m.is_api_error_message === true) return null;
    const content = object(m.message)?.content;
    if (!Array.isArray(content)) return null;
    const blocks: ContentBlock[] = [];
    for (const raw of content) {
      const b = object(raw);
      if (b?.type === "text" && typeof b.text === "string") blocks.push({ type: "text", text: b.text });
      if (b?.type === "tool_use" && typeof b.name === "string") blocks.push({ type: "tool_use", id: typeof b.id === "string" ? b.id : null, name: b.name, input: b.input });
    }
    const messageId = object(m.message)?.id;
    return { type: "assistant", content: blocks, subagent: typeof m.parent_tool_use_id === "string", ...(typeof messageId === "string" && { messageId }) };
  }
  if (m.type === "stream_event" && typeof m.parent_tool_use_id !== "string") {
    const event = object(m.event);
    if (event?.type === "message_start") return { type: "partial", start: true };
    const delta = object(event?.delta);
    if (event?.type === "content_block_delta" && delta?.type === "text_delta" && typeof delta.text === "string") return { type: "partial", start: false, text: delta.text };
    return null;
  }
  if (m.type === "result") {
    const usage = object(m.usage) ?? {};
    return {
      type: "result",
      isError: m.is_error === true,
      subtype: typeof m.subtype === "string" ? m.subtype : "",
      result: typeof m.result === "string" ? m.result : "",
      totalCostUsd: number(m.total_cost_usd),
      usage: {
        inputTokens: number(usage.input_tokens),
        outputTokens: number(usage.output_tokens),
        cacheReadTokens: number(usage.cache_read_input_tokens),
        cacheCreationTokens: number(usage.cache_creation_input_tokens),
      },
      durationMs: number(m.duration_ms),
      own: object(m.origin)?.kind === "task-notification",
    };
  }
  return null;
}

/** What the box knows about a process's output so far: which turn it is on, and the cumulative totals at the previous
 * result (a process's results are cumulative, and a resumed one starts from earlier turns' totals). */
export interface Reading {
  turn: TurnId | null;
  started: boolean;
  totals: { usd: number; input: number; output: number; cacheRead: number; cacheCreation: number } | null;
  /** The current assistant message's text so far, from partial messages. */
  draft: string;
  /** What a command of Claude Code's own told the owner this turn. */
  printed: string;
  /** The step of the compaction now running. */
  compacting: string | null;
}

export const FRESH_READING: Reading = { turn: null, started: false, totals: null, draft: "", printed: "", compacting: null };

/** A turn's frame before the journal numbers it: everything the box says about a turn. */
export type Emit =
  | Omit<Extract<BoxFrame, { t: "accepted" }>, "seq">
  | Omit<Extract<BoxFrame, { t: "steered" }>, "seq">
  | Omit<Extract<BoxFrame, { t: "started" }>, "seq">
  | Extract<BoxFrame, { t: "progress" }>
  | Extract<BoxFrame, { t: "delta" }>
  | Omit<Extract<BoxFrame, { t: "finished" }>, "seq">
  | Omit<Extract<BoxFrame, { t: "ask" }>, "seq">
  | Omit<Extract<BoxFrame, { t: "notify" }>, "seq">;

/** Text this short may be Claude Code's own refusal rather than a reply that happens to mention a limit. */
const NOTICE_LENGTH = 500;

/** The outcome a result line means. The limit and terminal patterns are only read off errors and short notices, so a
 * reply that discusses usage limits is still a reply. */
export function resultOutcome(text: string, isError: boolean, subtype: string, now: number): Outcome {
  const notice = isError || text.length < NOTICE_LENGTH;
  if (notice && LIMIT.test(text)) return { kind: "limited", until: limitResetsAt(text, now) };
  if (notice && inTerminal(text)) return { kind: "in-terminal" };
  if (isError) return { kind: "error", message: text || subtype || "Claude Code reported an error" };
  return { kind: "done" };
}

/** The frames one message yields, and the reading after it:
 *   read or user replay (the first)  -> started
 *   assistant                        -> progress (text blocks, and tool_use as { id, name, summary, detail })
 *   tool results                     -> progress ({ result } per tool call)
 *   compacting                       -> progress (a step of its own), and started when nothing said so yet
 *   printed                          -> kept, for a result that says nothing
 *   result                           -> finished { resultOutcome, reply: result or printed, none with an error, whose
 *                                       outcome has its words, usage: turnUsage(before, after) };
 *                                       turn cleared */
export function translate(message: StreamMessage, reading: Reading, session: string, now: number): { emits: Emit[]; reading: Reading } {
  const turn = reading.turn;
  switch (message.type) {
    case "system":
    case "models":
    case "control":
    case "host-request":
    case "tasks":
    case "task":
    case "task_progress":
    case "movable":
      return { emits: [], reading };
    case "partial": {
      if (turn === null) return { emits: [], reading };
      const draft = message.start ? "" : reading.draft + message.text;
      return { emits: message.start ? [] : [{ t: "delta", turn, text: draft }], reading: { ...reading, draft } };
    }
    case "results":
      if (turn === null) return { emits: [], reading };
      return { emits: [{ t: "progress", turn, steps: message.results.map((r) => ({ kind: "result", id: r.id, text: cut(r.text, DETAIL_LIMIT), failed: r.failed })) }], reading };
    case "compacting": {
      const id = message.id ?? reading.compacting;
      if (turn === null || id === null) return { emits: [], reading };
      const step: Step = message.id === null ? { kind: "result", id, text: "", failed: message.failed } : { kind: "tool", id, name: "context compaction", summary: "" };
      const started: Emit[] = reading.started ? [] : [{ t: "started", turn, session, at: now }];
      return { emits: [...started, { t: "progress", turn, steps: [step] }], reading: { ...reading, started: true, compacting: message.id } };
    }
    case "printed":
      return { emits: [], reading: { ...reading, printed: message.text } };
    case "read":
    case "user":
      if (turn === null || reading.started) return { emits: [], reading };
      return { emits: [{ t: "started", turn, session, at: now }], reading: { ...reading, started: true } };
    case "assistant": {
      if (turn === null) return { emits: [], reading };
      const steps: Step[] = [];
      for (const block of message.content) {
        if (block.type === "text" && !message.subagent && block.text.trim() !== "") steps.push({ kind: "text", text: block.text });
        if (block.type === "tool_use") steps.push(toolStep(block));
      }
      return { emits: steps.length ? [{ t: "progress", turn, steps }] : [], reading };
    }
    case "result": {
      const after = {
        usd: message.totalCostUsd,
        input: message.usage.inputTokens,
        output: message.usage.outputTokens,
        cacheRead: message.usage.cacheReadTokens,
        cacheCreation: message.usage.cacheCreationTokens,
      };
      const next: Reading = { turn: null, started: false, totals: after, draft: "", printed: "", compacting: null };
      if (turn === null) return { emits: [], reading: next };
      const outcome = resultOutcome(message.result, message.isError, message.subtype, now);
      const usage = turnUsage(reading.totals, after, message.durationMs);
      const reply = outcome.kind === "error" ? "" : message.result || reading.printed;
      return { emits: [{ t: "finished", turn, outcome, reply, usage, at: now }], reading: next };
    }
  }
}

const SUMMARY_LIMIT = 60;

function short(text: string): string {
  const line = text.split("\n", 1)[0]!.trim();
  return line.length <= SUMMARY_LIMIT ? line : line.slice(0, SUMMARY_LIMIT - 1) + "…";
}

function field(input: unknown, key: string): string | null {
  const v = object(input)?.[key];
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

/** A tool call as one step: its few words, and its input as the owner reads it, cut to DETAIL_LIMIT. */
function toolStep(block: Extract<ContentBlock, { type: "tool_use" }>): Step {
  const step = summary(block.name, block.input);
  if (step.kind !== "tool") return step;
  return { ...step, ...(block.id ? { id: block.id } : {}), detail: cut(detail(block.name, block.input), DETAIL_LIMIT) };
}

/** A tool call's input the way Claude Code shows it: the command, the file and what changes in it, the query, or the
 * code; any other tool's input as JSON. */
export function detail(name: string, input: unknown): string {
  const path = field(input, "file_path") ?? field(input, "notebook_path");
  const lines = (prefix: string, text: string | null) => (text ?? "").split("\n").map((l) => prefix + l).join("\n");
  switch (name) {
    case "Bash":
      return field(input, "command") ?? "";
    case "Write":
      return `${path}\n\n${field(input, "content") ?? ""}`;
    case "Edit":
      return `${path}\n\n${lines("- ", field(input, "old_string"))}\n${lines("+ ", field(input, "new_string"))}`;
    case "Read":
      return path ?? "";
    case "Grep":
    case "Glob":
      return [field(input, "pattern"), field(input, "path"), field(input, "glob")].filter(Boolean).join("  ");
    case "WebFetch":
      return [field(input, "url"), field(input, "prompt")].filter(Boolean).join("\n\n");
    case "WebSearch":
      return field(input, "query") ?? "";
    case "Task":
    case "Agent":
      return [field(input, "description"), field(input, "prompt")].filter(Boolean).join("\n\n");
    case "Skill":
      return [field(input, "skill"), field(input, "args")].filter(Boolean).join(" ");
  }
  const code = field(input, "code");
  if (code) return code;
  return input === undefined ? "" : JSON.stringify(input, null, 2);
}

/** A tool result's text: its text blocks, an image as `[image]`. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((raw) => {
      const b = object(raw);
      if (b?.type === "text" && typeof b.text === "string") return b.text;
      return b?.type === "image" ? "[image]" : "";
    })
    .filter(Boolean)
    .join("\n");
}

/** A tool call in a few words, never its arguments' contents: `Edit plan.md`, `Bash git status`, `tools.run`. */
export function summary(name: string, input: unknown): Step {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return { kind: "tool", name: `${mcp[1]}.${mcp[2]}`, summary: "" };
  const path = field(input, "file_path") ?? field(input, "notebook_path");
  if (path) return { kind: "tool", name, summary: basename(path) };
  const command = field(input, "command");
  if (name === "Bash" && command) return { kind: "tool", name, summary: short(command) };
  const pattern = field(input, "pattern");
  if (pattern) return { kind: "tool", name, summary: short(pattern) };
  const url = field(input, "url");
  if (url) {
    try {
      return { kind: "tool", name, summary: new URL(url).hostname };
    } catch {
      return { kind: "tool", name, summary: "" };
    }
  }
  const words = (name === "Skill" ? field(input, "skill") : null) ?? field(input, "description") ?? field(input, "query");
  return { kind: "tool", name, summary: words ? short(words) : "" };
}

function delta(after: number, before: number | undefined): number {
  return before === undefined || after < before ? after : after - before;
}

/** This turn's usage: the difference between the cumulative totals after and before it. A total that went down means
 * a new counter (a restarted process), so the value after is the turn's own. */
export function turnUsage(before: Reading["totals"], after: NonNullable<Reading["totals"]>, durationMs: number): TurnUsage {
  return {
    apiEquivalentUsd: Math.round(delta(after.usd, before?.usd) * 1e6) / 1e6,
    inputTokens: delta(after.input, before?.input),
    outputTokens: delta(after.output, before?.output),
    cacheReadTokens: delta(after.cacheRead, before?.cacheRead),
    cacheCreationTokens: delta(after.cacheCreation, before?.cacheCreation),
    durationMs,
  };
}

/** The land runner's usage-limit pattern (runner.py LIMIT), plus the reset time when the message names one. */
export const LIMIT =
  /you(?:'|’)ve (?:hit|reached) your [^\n]{0,40}?limit|you(?:'|’)re out of (?:usage )?credits|usage limit reached|limit resets at/i;

const IN_TERMINAL = [
  /\b(?:session|conversation)\b[^\n]{0,120}?\b(?:is )?(?:already (?:open|opened|in use|running|active)|in use (?:by|in) another|being used by another|locked by another)/i,
  /\balready (?:open|running|in use) in another (?:process|terminal|window|session)\b/i,
];

/** Whether Claude Code refused the session because it is already open in another process on this Sprite (the owner's
 * terminal through guest SSH). The wording is unmeasured: re-check it on a Sprite (milestone 8). */
export function inTerminal(text: string): boolean {
  return IN_TERMINAL.some((pattern) => pattern.test(text));
}

const EPOCH_RESET = /limit reached\|(\d{10})\b/i;
const CLOCK_RESET = /resets(?: at)? (\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)*)\))?/i;

/** The wall clock of `at` in `timezone`, read as if it were UTC, minus `at`: the zone's offset at that instant. */
function offsetMs(timezone: string, at: number): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: timezone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })
      .formatToParts(at)
      .map((p) => [p.type, Number(p.value)]),
  );
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!) - Math.floor(at / 1000) * 1000;
}

/** When the usage limit in `text` resets: Claude Code's `limit reached|<epoch>` form, or `resets [at] 3pm (Zone)`
 * read as the next such clock time after `now` in that zone (UTC when none is named). Null when it names no time. */
export function limitResetsAt(text: string, now: number): number | null {
  const epoch = EPOCH_RESET.exec(text);
  if (epoch) return Number(epoch[1]) * 1000;
  const clock = CLOCK_RESET.exec(text);
  if (!clock) return null;
  let hour = Number(clock[1]);
  const minute = clock[2] ? Number(clock[2]) : 0;
  const meridiem = clock[3]?.toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  const zone = clock[4] ?? "UTC";
  try {
    offsetMs(zone, now);
  } catch {
    return null;
  }
  const local = new Date(now + offsetMs(zone, now));
  for (let days = 0; days <= 2; days++) {
    const wall = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + days, hour, minute);
    const guess = wall - offsetMs(zone, wall);
    const at = wall - offsetMs(zone, guess);
    if (at > now) return at;
  }
  return null;
}

/** One entry of Claude Code's model list, in the wire's shape. */
function modelOption(raw: unknown): unknown {
  const m = object(raw);
  if (!m) return null;
  const efforts = m.supportsEffort === true && Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.filter(effortValue) : [];
  return { value: m.value, name: m.displayName, description: typeof m.description === "string" ? m.description : "", efforts };
}
