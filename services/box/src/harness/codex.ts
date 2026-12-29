// Codex as a harness: one `codex app-server` per open session, spoken to over stdio JSON-RPC. One per session because
// app-server releases a thread's writer lock only when its process ends.
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { CODEX_SIGN_IN, DETAIL_LIMIT, OPTIONS_LIMIT, workspaceUnauthorized, type ModelChoice, type Outcome, type Step, type TurnId, type TurnUsage, cut, effortValue, models } from "../../../chat/src/wire.ts";
import type { UserBlock } from "../attachments.ts";
import { AuthError, summary, telemetryEnv } from "../claude.ts";
import type { BoxConfig } from "../config.ts";
import type { MachineAuth } from "../machineauth.ts";
import { CHAT_TOOL_MS, type OwnerChannel, SECRET_ENV } from "../owner.ts";
import { botHome, codexOverrides, withCarryOn } from "../home.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BackfillMessage } from "../../../chat/src/wire.ts";
import { NativeInteraction, STOP_GRACE_MS, UNSUPPORTED_REQUEST, sessionEnv, type Background, type Catalog, type CloseMode, type Harness, type HarnessEvent, type HarnessSession, type OpenSpec, type TerminalOpen, type TerminalSpec, type TurnInput } from "./harness.ts";
import { codexMessages, codexModel, codexRollout, readText } from "./transcripts.ts";

export const END_GRACE_MS = 10_000;
const CATALOG_MS = 15_000;
/** A ChatGPT login from tokens the box holds (`chatgptAuthTokens`) is an experimental method of the app-server. */
const INITIALIZE = { clientInfo: { name: "bucky-box", version: "1" }, capabilities: { experimentalApi: true, requestAttestation: false } };
const TAIL_LIMIT = 4000;
/** Codex mostly reads a message within this by itself, so a turn is not cut for one sooner. */
const READS_MS = 2_000;

/** What a turn ends with when the model provider's edge refused the request outright with an HTML page: Codex would
 * otherwise retry routing discovery for about 23 s before failing. */
export const UPSTREAM_BLOCKED =
  "The model provider refused the connection (an HTML 403 page, not an API answer). Bucky's route to it is blocked; this is not your sign-in. Try again in a few minutes, or switch this bot to an API key.";

/** Whether an error notice is an upstream HTML 403 rather than an API's JSON error. */
export function upstreamBlocked(notice: string): boolean {
  return /\b403\b/.test(notice) && /<html|<!doctype|unable to load site/i.test(notice);
}

/** Credential and route variables Codex reads that would move a session off the machine's configured sign-in. */
const OPENAI_CREDENTIALS = /^(?:OPENAI_|CODEX_API_KEY$|CODEX_HOME$|AZURE_OPENAI_)/;

/** The app-server's environment: under the gateway, the base without any OpenAI credential, then the gateway's
 * placeholders, git routes, and telemetry; elsewhere the base as it is (this machine's own `codex login`). */
export function codexEnv(base: NodeJS.ProcessEnv, config: BoxConfig, machine: MachineAuth | null, owner: OwnerChannel | null): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) if (value !== undefined) env[key] = value;
  if (config.modelAuth.kind === "gateway") {
    for (const key of Object.keys(env)) if (OPENAI_CREDENTIALS.test(key)) delete env[key];
    if (!machine) throw new AuthError("The gateway has not said how this bot signs in to Codex yet. Send the message again in a moment.");
    if (!machine.codex) throw new AuthError("This bot has no Codex sign-in. Add an OpenAI key or a ChatGPT sign-in in the app's account settings, then send the message again.");
    Object.assign(env, machine.codex.env, machine.git);
  }
  const telemetry = telemetryEnv(config);
  return { ...env, BOT_GATEWAY_URL: telemetry.BOT_GATEWAY_URL!, BOT_TOKEN: config.botToken, ...(owner ? { [SECRET_ENV]: owner.secret } : {}) };
}

const toml = (value: string) => JSON.stringify(value);

type ChatgptLogin = NonNullable<NonNullable<MachineAuth["codex"]>["chatgpt"]>;

/** The TUI needs the local placeholder in auth.json. Remove it when switching away from ChatGPT. */
export function signTerminalIn(home: string, chatgpt: ChatgptLogin | null, now: number): void {
  const dir = join(home, ".codex");
  const file = join(dir, "auth.json");
  if (!chatgpt) return rmSync(file, { force: true });
  const tokens = { id_token: chatgpt.accessToken, access_token: chatgpt.accessToken, refresh_token: "", account_id: chatgpt.accountId };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens, last_refresh: new Date(now).toISOString() })}\n`, { mode: 0o600 });
}

/** `-c` overrides: the gateway's provider settings, this session's MCP servers, then the bot's home (home.ts). Header
 * values are read by Codex from the environment, so no secret is written to an argument. */
export function codexArgs(config: BoxConfig, session: string, machine: MachineAuth | null, owner: OwnerChannel | null, home: string): string[] {
  const overrides: string[] = [];
  if (config.modelAuth.kind === "gateway") overrides.push('web_search="live"');
  for (const [key, value] of Object.entries(machine?.codex?.config ?? {})) overrides.push(`${key}=${value}`);
  overrides.push(`mcp_servers.tools.url=${toml(config.tools.href)}`, `mcp_servers.tools.bearer_token_env_var=${toml("BOT_TOKEN")}`, `mcp_servers.tools.http_headers={ "X-Session" = ${toml(session)} }`);
  if (owner) {
    overrides.push(`mcp_servers.chat.url=${toml(`${owner.url}/mcp/${session}`)}`, `mcp_servers.chat.bearer_token_env_var=${toml(SECRET_ENV)}`, `mcp_servers.chat.tool_timeout_sec=${CHAT_TOOL_MS / 1000}`);
    overrides.push(`mcp_servers.bucky.url=${toml(`${owner.url}/bucky/${session}`)}`, `mcp_servers.bucky.bearer_token_env_var=${toml(SECRET_ENV)}`);
  }
  overrides.push(...codexOverrides(botHome(home), !!owner));
  overrides.push("check_for_update_on_startup=false");
  return ["app-server", ...overrides.flatMap((o) => ["-c", o])];
}

/** One entry of `model/list`, in the wire's shape. */
function modelOption(raw: Record<string, unknown>): unknown {
  const efforts = Array.isArray(raw.supportedReasoningEfforts) ? raw.supportedReasoningEfforts.map((e) => (e as { reasoningEffort?: unknown }).reasoningEffort).filter(effortValue) : [];
  return { value: raw.id, name: raw.displayName, description: typeof raw.description === "string" ? raw.description : "", efforts: efforts.slice(0, 10) };
}

export function catalogOf(data: unknown): Catalog | null {
  if (!Array.isArray(data)) return null;
  const shown = data.filter((m): m is Record<string, unknown> => typeof m === "object" && m !== null && (m as { hidden?: unknown }).hidden !== true);
  const offered = models(shown.map(modelOption));
  if (!offered) return null;
  const preferred = shown.find((m) => m.isDefault === true)?.id;
  const first = offered.filter((m) => m.value === preferred);
  return { models: [...first, ...offered.filter((m) => m.value !== preferred)], defaultModel: typeof preferred === "string" ? preferred : null };
}

async function listCatalog(page: (params: Record<string, unknown>) => Promise<Record<string, unknown> | null>): Promise<Catalog | null> {
  const data: unknown[] = [];
  const seen = new Set<string>();
  let params = {};
  for (;;) {
    const result = await page(params);
    if (!Array.isArray(result?.data)) return null;
    data.push(...result.data);
    const cursor = result.nextCursor;
    if (!cursor) return catalogOf(data);
    if (typeof cursor !== "string" || seen.has(cursor) || seen.size >= 100) return null;
    seen.add(cursor);
    params = { cursor };
  }
}

type Input = { type: "text"; text: string; text_elements: [] } | { type: "image"; url: string };

function input(content: string | UserBlock[]): Input[] {
  if (typeof content === "string") return [{ type: "text", text: content, text_elements: [] }];
  return content.map((block): Input => (block.type === "text" ? { type: "text", text: block.text, text_elements: [] } : { type: "image", url: `data:${block.source.media_type};base64,${block.source.data}` }));
}

export class CodexHarness implements Harness {
  readonly id = "codex" as const;
  private catalogKnown = false;
  private readonly config: BoxConfig;
  private readonly spawner: typeof spawn;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(config: BoxConfig, spawner: typeof spawn = spawn, now: () => number = Date.now, env: NodeJS.ProcessEnv = process.env) {
    this.config = config;
    this.spawner = spawner;
    this.now = now;
    this.env = env;
  }

  /** `codex resume <thread>` with the app-server's own overrides, so the TUI signs in and reaches tools as turns do. */
  terminal(spec: TerminalOpen): TerminalSpec {
    const overrides = codexArgs(this.config, spec.session.id, spec.machine, spec.owner, this.home()).slice(1);
    if (spec.choice.model !== null) overrides.push("-c", `model=${toml(spec.choice.model)}`);
    if (spec.choice.effort !== null) overrides.push("-c", `model_reasoning_effort=${toml(spec.choice.effort)}`);
    const env = codexEnv(sessionEnv(this.env, spec.session), this.config, spec.machine, spec.owner);
    if (this.config.modelAuth.kind === "gateway") signTerminalIn(this.home(), spec.machine?.codex?.chatgpt ?? null, this.now());
    const argv = spec.native === null ? [this.config.codex, ...overrides] : [this.config.codex, "resume", ...overrides, spec.native];
    return { argv, env, cwd: this.config.project.dir };
  }

  private home(): string {
    return this.env.HOME ?? homedir();
  }

  transcript(native: string): BackfillMessage[] {
    return codexMessages(readText(this.transcriptFile(native)));
  }

  transcriptFile(native: string): string | null {
    return codexRollout(this.codexHome(), native);
  }

  private codexHome(): string {
    const own = this.config.modelAuth.kind === "gateway" ? undefined : this.env.CODEX_HOME;
    return own ?? join(this.home(), ".codex");
  }

  async reads(): Promise<string[]> {
    const names = await readdir(this.codexHome()).catch(() => []);
    return names.filter((name) => /\.sqlite(-wal)?$/.test(name)).map((name) => join(this.codexHome(), name));
  }

  modelIn(text: string): string | null {
    return codexModel(text);
  }

  /** A short-lived app-server's `model/list`: about a second, with no thread opened. Null when it cannot sign in or
   * answer within CATALOG_MS. */
  async catalog(machine: MachineAuth | null): Promise<Catalog | null> {
    if (this.catalogKnown) return null;
    let env: Record<string, string>;
    try {
      env = codexEnv(this.env, this.config, machine, null);
    } catch {
      return null;
    }
    const child = this.spawner(this.config.codex, codexArgs(this.config, "catalog", machine, null, this.home()), { cwd: this.config.project.dir, env, stdio: ["pipe", "pipe", "pipe"] });
    const answers = new Map<number, (result: Record<string, unknown> | null) => void>();
    child.stdin?.on("error", () => {});
    child.on("error", () => {
      for (const done of answers.values()) done(null);
    });
    createInterface({ input: child.stdout! }).on("line", (line) => {
      try {
        const m = JSON.parse(line) as { id?: unknown; result?: Record<string, unknown>; error?: unknown };
        if (typeof m.id === "number") answers.get(m.id)?.(m.error ? null : (m.result ?? {}));
      } catch {
        // not a JSON-RPC line
      }
    });
    let next = 0;
    const call = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown> | null>((resolve) => {
        const id = ++next;
        answers.set(id, resolve);
        child.stdin?.write(JSON.stringify({ id, method, params }) + "\n");
      });
    const asked = (async () => {
      if (!(await call("initialize", INITIALIZE))) return null;
      child.stdin?.write(JSON.stringify({ method: "initialized" }) + "\n");
      const chatgpt = machine?.codex?.chatgpt;
      if (chatgpt && !(await call("account/login/start", { type: "chatgptAuthTokens", accessToken: chatgpt.accessToken, chatgptAccountId: chatgpt.accountId, chatgptPlanType: chatgpt.planType }))) return null;
      return listCatalog((params) => call("model/list", params));
    })();
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), CATALOG_MS).unref());
    const catalog = await Promise.race([asked, timeout]);
    child.kill("SIGTERM");
    if (catalog) this.catalogKnown = true;
    return catalog;
  }

  open(spec: OpenSpec, on: (event: HarnessEvent) => void): HarnessSession {
    const env = codexEnv(sessionEnv(this.env, spec.session), this.config, spec.machine, spec.owner);
    const argv = codexArgs(this.config, spec.session.id, spec.machine, spec.owner, this.home());
    const askCatalog = !this.catalogKnown;
    const settings = { cwd: this.config.project.dir, model: spec.choice.model, ...(this.config.modelAuth.kind === "native" ? {} : { approvalPolicy: "never", sandbox: "danger-full-access" }) };
    return new CodexSession(this.spawner(this.config.codex, argv, { cwd: this.config.project.dir, env, detached: true, stdio: ["pipe", "pipe", "pipe"] }), spec, settings, this.now, askCatalog, (event) => {
      if (event.t === "catalog") {
        if (this.catalogKnown) return;
        this.catalogKnown = true;
      }
      on(event);
    });
  }
}

/** Items whose text the agent says to its owner. */
const WORDS = new Set(["agentMessage", "plan"]);
/** Items that report no work of their own: what the owner said, what the model thought, a pause. */
const NOT_WORK = new Set(["userMessage", "hookPrompt", "reasoning", "functionCallOutput", "sleep"]);
/** Items that say what they did only once they are done. */
const SAYS_LATE = new Set(["fileChange", "webSearch", "subAgentActivity", "collabAgentToolCall"]);

/** The tool call an item is, under the names every harness's steps use; a kind this box does not know keeps Codex's own. */
function call(type: string, item: Record<string, unknown>): { name: string; summary: string; detail?: string } | null {
  switch (type) {
    case "fileChange": {
      const paths = Array.isArray(item.changes) ? item.changes.map((c) => String((c as { path?: unknown }).path ?? "")) : [];
      return { name: "Edit", summary: basename(paths[0] ?? ""), detail: cut(paths.join("\n"), DETAIL_LIMIT) };
    }
    case "mcpToolCall":
      return { name: `${String(item.server)}.${String(item.tool)}`, summary: "" };
    case "webSearch": {
      const action = item.action as { type?: unknown; url?: unknown } | null | undefined;
      if (typeof action?.url === "string") return summary("WebFetch", { url: action.url }) as Extract<Step, { kind: "tool" }>;
      return { name: "WebSearch", summary: cut(String(item.query ?? ""), 160) };
    }
    case "subAgentActivity":
      return item.kind === "started" ? { name: "Agent", summary: basename(String(item.agentPath ?? "")) } : null;
    case "collabAgentToolCall":
      return item.tool === "spawnAgent" ? (summary("Agent", { description: item.prompt }) as Extract<Step, { kind: "tool" }>) : null;
    default:
      return { name: type.replace(/[A-Z]/g, (letter) => " " + letter.toLowerCase()), summary: "" };
  }
}

interface Pending {
  resolve(result: Record<string, unknown>): void;
  reject(error: { code: number; message: string }): void;
}

class CodexSession implements HarnessSession {
  readonly harness = "codex" as const;
  private readonly child: ChildProcess;
  private readonly now: () => number;
  private readonly on: (event: HarnessEvent) => void;
  private readonly pending = new Map<number, Pending>();
  private next = 0;
  native: string | null = null;
  private newThread = false;
  private ready = false;
  private queued: TurnInput | null = null;
  private inflight: TurnId | null = null;
  /** Codex's id for the turn in flight, once it says it. */
  private codexTurn: string | null = null;
  /** Counts what is sent, because one turn can be sent twice and a late answer belongs to the first. */
  private sends = 0;
  /** The messages offered to the turn in flight that nothing says it read; `read` waits for a turn being cut to end. */
  private offered: (TurnInput & { at: number; read?: true })[] = [];
  /** The turn in flight is cut for them. */
  private cutting = false;
  private started = false;
  /** The message being written; empty once Codex has all of it. */
  private draft = "";
  /** It tells how the work goes, which the owner finds only among the steps, so none of it shows as it is written. */
  private aside = false;
  private reply = "";
  private steps = new Set<string>();
  private readonly questions = new Set<string>();
  private readonly interaction = new NativeInteraction();
  private usage: TurnUsage | null = null;
  private choice: ModelChoice;
  private readonly commands = new Set<string>();
  /** Threads of the agents this one started that still run. */
  private readonly agents = new Set<string>();
  private active: number;
  private progressAt: number;
  private ending: "stop" | "wait" | "now" | null = null;
  private gone = false;
  private tail = "";
  private readonly closed: Promise<void>;
  private readonly machine: MachineAuth | null;

  constructor(child: ChildProcess, spec: OpenSpec, settings: Record<string, unknown>, now: () => number, askCatalog: boolean, on: (event: HarnessEvent) => void) {
    this.child = child;
    this.now = now;
    this.on = on;
    this.choice = spec.choice;
    this.machine = spec.machine;
    this.active = now();
    this.progressAt = now();
    child.stdin?.on("error", () => {});
    child.stderr?.setEncoding("utf8").on("data", (text: string) => this.keep(text));
    createInterface({ input: child.stdout! }).on("line", (line) => this.read(line));
    this.closed = new Promise((resolve) => {
      let done = false;
      const close = () => {
        if (done) return;
        done = true;
        this.exited();
        resolve();
      };
      child.on("error", (error) => {
        this.keep(`${error.message}\n`);
        if (child.pid === undefined) close();
      });
      child.on("close", close);
    });
    void this.begin(spec, settings, askCatalog).catch((error: { code?: number; message?: string }) => this.refused(String(error?.message ?? error)));
  }

  private async begin(spec: OpenSpec, settings: Record<string, unknown>, askCatalog: boolean): Promise<void> {
    await this.call("initialize", INITIALIZE);
    this.write({ method: "initialized" });
    const chatgpt = this.machine?.codex?.chatgpt;
    if (chatgpt) await this.call("account/login/start", { type: "chatgptAuthTokens", accessToken: chatgpt.accessToken, chatgptAccountId: chatgpt.accountId, chatgptPlanType: chatgpt.planType });
    const opened = spec.native ? await this.call("thread/resume", { threadId: spec.native, ...settings }) : await this.call("thread/start", settings);
    this.native = String((opened.thread as { id?: unknown } | undefined)?.id ?? spec.native);
    this.newThread = !spec.native;
    this.ready = true;
    this.on({ t: "ready" });
    const queued = this.queued;
    this.queued = null;
    if (queued) this.start([queued]);
    if (askCatalog) void this.listModels();
  }

  private async listModels(): Promise<void> {
    const catalog = await listCatalog((params) => this.call("model/list", params)).catch(() => null);
    if (catalog) this.on({ t: "catalog", catalog });
  }

  send(turn: TurnInput): void {
    this.begun(turn.turn, false);
    if (this.ready) this.start([turn]);
    else this.queued = turn;
  }

  private begun(turn: TurnId, started: boolean): void {
    this.inflight = turn;
    this.sends += 1;
    this.started = started;
    this.codexTurn = null;
    this.draft = "";
    this.reply = "";
    this.usage = null;
    this.active = this.now();
  }

  /** Start the turn in flight, on its message and those read with it. */
  private start(messages: [TurnInput, ...TurnInput[]]): void {
    const { turn, choice } = messages[0];
    this.choice = choice ?? this.choice;
    const send = this.sends;
    const current = () => this.inflight === turn && this.sends === send;
    this.call("turn/start", { threadId: this.native, clientUserMessageId: turn, input: messages.flatMap((m) => input(m.content)), model: this.choice.model, effort: this.choice.effort })
      .then((result) => {
        const id = (result.turn as { id?: unknown } | undefined)?.id;
        if (typeof id === "string" && current()) this.codexTurn ??= id;
      })
      .catch((error: { message?: string }) => {
        if (current()) this.finish({ kind: "error", message: String(error?.message ?? error) });
      });
  }

  /** A running turn keeps its model: Codex can change it only behind `step_model_switching`, still in development. */
  choose(choice: ModelChoice): void {
    this.choice = choice;
  }

  /** Codex accepts a message at once, and reads it between two of the turn's steps. */
  steer(message: TurnInput): void {
    const { turn, content, choice } = message;
    if (this.inflight === null || !this.codexTurn || !this.native || this.closing || this.offered.some((o) => o.turn === turn)) return;
    if (choice) this.choose(choice);
    const offer = { ...message, at: this.now() };
    this.offered.push(offer);
    this.call("turn/steer", { threadId: this.native, expectedTurnId: this.codexTurn, clientUserMessageId: turn, input: input(content) }).catch(() => {
      this.offered = this.offered.filter((o) => o !== offer);
    });
  }

  /** As Esc in Codex's own prompt box: the turn is cut, and what it had not read is the next one. Its running command goes
   * on in the background. A message it was offered just now is likely read without that. */
  steerNow(turns: TurnId[]): boolean {
    if (this.inflight === null || !this.codexTurn || this.closing || !this.offered.some((o) => turns.includes(o.turn))) return false;
    const held = this.offered.filter((o) => turns.includes(o.turn));
    const running = this.codexTurn;
    const cutNow = () => {
      if (this.cutting || this.codexTurn !== running || this.closing || !held.some((o) => this.offered.includes(o))) return;
      this.cutting = true;
      void this.call("turn/interrupt", { threadId: this.native, turnId: running }).catch(() => {});
    };
    const wait = Math.min(...held.map((o) => o.at)) + READS_MS - this.now();
    if (wait > 0) setTimeout(cutNow, wait).unref();
    else cutNow();
    return true;
  }

  private heeded(message: Record<string, unknown>): void {
    const offer = this.offered.find((o) => o.turn === message.clientId);
    if (!offer || this.inflight === null) return;
    if (this.cutting) offer.read = true;
    else this.steered(offer, this.inflight);
  }

  private steered(offer: TurnInput, target: TurnId): void {
    this.offered = this.offered.filter((o) => o !== offer);
    this.on({ t: "steered", turn: offer.turn, target, at: this.now() });
  }

  /** The turn was cut for the messages offered to it, which Codex forgets with it: they are the next one, together. */
  private goOn(): void {
    const [first, ...rest] = this.offered;
    const draft = this.draft;
    this.finish({ kind: "stopped" });
    if (!first || this.inflight !== null || this.closing) return;
    this.begun(first.turn, true);
    this.on({ t: "taken", turn: first.turn, at: this.now() });
    for (const offer of rest) this.steered(offer, first.turn);
    void this.remember(draft).then(() => this.start([{ ...first, content: withCarryOn(first.content) }, ...rest]));
  }

  interrupt(): void {
    if (this.ending !== null) return;
    this.ending = "stop";
    if (this.inflight === null || !this.native || !this.codexTurn) return this.signal("SIGTERM");
    void this.call("turn/interrupt", { threadId: this.native, turnId: this.codexTurn }).catch(() => {});
    const timer = setTimeout(() => this.signal("SIGTERM"), STOP_GRACE_MS);
    this.child.once("exit", () => clearTimeout(timer));
  }

  /** Codex forgets a message it was stopped in the middle of, so the thread gets it back. */
  private async remember(text: string): Promise<void> {
    if (this.gone || !this.native || !text.trim()) return;
    const item = { type: "message", role: "assistant", content: [{ type: "output_text", text }] };
    await this.call("thread/inject_items", { threadId: this.native, items: [item] }).catch(() => {});
  }

  background(stuckMs: number): Background {
    const working = this.commands.size > 0 || this.agents.size > 0;
    return { working, holds: working && this.now() - this.progressAt < stuckMs };
  }

  lastActivity(): number {
    return this.active;
  }

  async close(mode: CloseMode): Promise<void> {
    if (this.gone) return;
    if (mode === "now" || mode === "memory") {
      if (this.inflight !== null) this.finish({ kind: "interrupted" });
      this.ending = "now";
      if (mode === "memory") signalGroup(this.child, "SIGKILL");
      else this.signal("SIGTERM");
    } else if (this.ending === null || this.ending === "stop") {
      this.ending = "wait";
      this.child.stdin?.end();
      if (mode !== "idle") this.killLater();
    }
    return this.closed;
  }

  private call(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => this.rpc(method, params, { resolve, reject }));
  }

  private rpc(method: string, params: Record<string, unknown>, pending: Pending): void {
    const id = ++this.next;
    this.pending.set(id, pending);
    this.write({ id, method, params });
  }

  private write(message: Record<string, unknown>): void {
    this.child.stdin?.write(JSON.stringify(message) + "\n");
  }

  private read(line: string): void {
    this.active = this.now();
    this.progressAt = this.now();
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(line) as Record<string, unknown>;
    } catch {
      if (line.trim() !== "") this.keep(line + "\n");
      return;
    }
    if (typeof m.id === "number" && m.method === undefined) {
      const waiting = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (!waiting) return;
      if (m.error) waiting.reject(m.error as { code: number; message: string });
      else waiting.resolve((m.result ?? {}) as Record<string, unknown>);
      return;
    }
    if (m.id !== undefined && typeof m.method === "string") return this.request(m.id, m.method);
    if (typeof m.method === "string") this.notified(m.method, (m.params ?? {}) as Record<string, unknown>);
  }

  /** A request Codex makes of the box: a token refresh gets the same placeholders; anything else is declined, since the
   * box never approves on the owner's behalf and runs with approvals off. */
  private request(id: unknown, method: string): void {
    const chatgpt = this.machine?.codex?.chatgpt;
    if (method === "account/chatgptAuthTokens/refresh" && chatgpt) return this.write({ id, result: { accessToken: chatgpt.accessToken, chatgptAccountId: chatgpt.accountId, chatgptPlanType: chatgpt.planType } });
    if (method !== "account/chatgptAuthTokens/refresh") this.interaction.requested(this.inflight);
    this.write({ id, error: { code: -32601, message: UNSUPPORTED_REQUEST } });
  }

  private notified(method: string, p: Record<string, unknown>): void {
    const item = (p.item ?? null) as Record<string, unknown> | null;
    if (typeof p.threadId === "string" && this.native !== null && p.threadId !== this.native) return this.agentNotified(p.threadId, method, item);
    switch (method) {
      case "turn/started": {
        // Codex only persists a rollout once the first turn begins.
        if (this.newThread && this.native) {
          this.newThread = false;
          this.on({ t: "native", id: this.native });
        }
        const id = String((p.turn as { id?: unknown } | undefined)?.id ?? "");
        if (this.inflight === null && this.ending === null) {
          const own = `own:${randomUUID()}`;
          this.inflight = own;
          this.codexTurn = id;
          this.started = true;
          this.on({ t: "own", turn: own, at: this.now() });
          return;
        }
        if (this.inflight === null) return;
        this.codexTurn ??= id;
        if (this.started) return;
        this.started = true;
        this.on({ t: "started", turn: this.inflight, at: this.now() });
        return;
      }
      case "item/started":
        if (item?.type === "agentMessage") {
          this.draft = "";
          this.aside = item.phase === "commentary";
        } else if (item?.type === "userMessage") this.heeded(item);
        else if (item) this.worked(item, false);
        return;
      case "item/agentMessage/delta":
        if (this.inflight === null || this.aside) return;
        this.draft += String(p.delta ?? "");
        this.on({ t: "delta", turn: this.inflight, text: this.draft });
        return;
      case "item/completed":
        if (!item) return;
        if (WORDS.has(String(item.type)) && typeof item.text === "string") {
          if (Array.isArray(item.questions) && item.questions.length && this.inflight !== null) {
            const id = String(item.id);
            if (this.questions.has(id)) return;
            this.questions.add(id);
            const first = item.questions[0];
            const choices = Array.isArray(first?.options) ? first.options.filter((s: unknown) => typeof s === "string" && s.trim()) : [];
            // An answer closes every question in the tab, so keep a batch together for one typed answer.
            const single = item.questions.length === 1 && choices.length <= OPTIONS_LIMIT && typeof first?.title === "string" && first.title.trim();
            this.on({ t: "ask", turn: this.inflight, question: single ? first.title : item.text, options: single ? choices : [], multi: false });
            this.reply = "";
            return;
          }
          const answer = item.phase === "partial_answer" || item.phase === "final_answer";
          const aside = item.phase === "commentary";
          this.draft = "";
          if (!item.text.trim()) return;
          if (!aside) this.reply = item.text;
          this.step({ kind: "text", text: item.text, ...((answer || aside || item.type === "plan") && { answer }), ...(aside && { aside }) });
        } else this.worked(item, true);
        return;
      case "thread/tokenUsage/updated": {
        const last = ((p.tokenUsage ?? {}) as { last?: Record<string, number> }).last ?? {};
        this.usage = { apiEquivalentUsd: 0, inputTokens: last.inputTokens ?? 0, outputTokens: last.outputTokens ?? 0, cacheReadTokens: last.cachedInputTokens ?? 0, cacheCreationTokens: last.cacheWriteInputTokens ?? 0, durationMs: 0 };
        return;
      }
      case "error": {
        const message = String((p.error as { message?: unknown } | undefined)?.message ?? "");
        const denied = this.machine?.codex?.chatgpt && workspaceUnauthorized(message);
        if (this.inflight !== null && (denied || upstreamBlocked(message))) {
          if (this.native && this.codexTurn) void this.call("turn/interrupt", { threadId: this.native, turnId: this.codexTurn }).catch(() => {});
          this.finish({ kind: "error", message: denied ? CODEX_SIGN_IN : UPSTREAM_BLOCKED });
        }
        return;
      }
      case "turn/completed": {
        const turn = (p.turn ?? {}) as { id?: string; status?: string; error?: { message?: string; codexErrorInfo?: unknown } | null; durationMs?: number | null };
        if (this.inflight === null || (this.codexTurn !== null && turn.id !== this.codexTurn)) return;
        if (this.usage && typeof turn.durationMs === "number") this.usage = { ...this.usage, durationMs: turn.durationMs };
        if (turn.status === "completed") {
          for (const offer of this.offered.filter((o) => o.read)) this.steered(offer, this.inflight);
          return this.finish({ kind: "done" }, this.reply);
        }
        if (turn.status === "interrupted" && this.cutting && this.ending === null) return this.goOn();
        if (turn.status === "interrupted") return this.finish(this.ending === "stop" ? { kind: "stopped" } : { kind: "interrupted" });
        if (turn.error?.codexErrorInfo === "usageLimitExceeded") return this.finish({ kind: "limited", until: null });
        const message = turn.error?.message || "Codex reported an error.";
        return this.finish({ kind: "error", message: this.machine?.codex?.chatgpt && workspaceUnauthorized(message) ? CODEX_SIGN_IN : message });
      }
    }
  }

  /** What an agent this one started does. Its commands are work of the turn; its words are for the agent that started
   * it, and its turns are not the owner's. */
  private agentNotified(thread: string, method: string, item: Record<string, unknown> | null): void {
    if (method === "turn/started") this.agents.add(thread);
    else if (method === "turn/completed" || method === "thread/closed") this.agents.delete(thread);
    else if (item && !WORDS.has(String(item.type)) && (method === "item/started" || method === "item/completed")) this.worked(item, method === "item/completed");
  }

  /** The steps of one item that is work: its call, once Codex says enough of it, and its result. */
  private worked(item: Record<string, unknown>, completed: boolean): void {
    const type = String(item.type), id = String(item.id);
    if (NOT_WORK.has(type)) return;
    if (type === "commandExecution") {
      const command = String(item.command ?? "");
      if (completed) this.commands.delete(id);
      else this.commands.add(id);
      if (!completed) return this.step({ kind: "tool", id, name: "Bash", summary: (summary("Bash", { command }) as { summary: string }).summary, detail: cut(command, DETAIL_LIMIT) });
      const exit = typeof item.exitCode === "number" ? item.exitCode : null;
      return this.step({ kind: "result", id, text: cut(String(item.aggregatedOutput ?? ""), DETAIL_LIMIT), failed: exit !== null && exit !== 0 });
    }
    const tool = completed || !SAYS_LATE.has(type) ? call(type, item) : null;
    if (tool) this.step({ ...tool, kind: "tool", id });
    if (tool && completed) this.step({ kind: "result", id, text: "", failed: item.status === "failed" || item.success === false });
  }

  private step(step: Step): void {
    if (this.inflight === null) return;
    const key = JSON.stringify(step);
    if (this.steps.has(key)) return;
    this.steps.add(key);
    this.on({ t: "progress", turn: this.inflight, steps: [step] });
  }

  /** The session could not be opened: a turn waiting for it finishes with Codex's words, then the process ends. */
  private refused(message: string): void {
    if (this.gone) return;
    this.ending ??= "now";
    const turn = this.queued?.turn ?? this.inflight;
    this.queued = null;
    if (turn !== null) {
      this.inflight = turn;
      this.finish(/active writer/i.test(message) ? { kind: "in-terminal" } : { kind: "error", message });
    }
    this.signal("SIGTERM");
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get closing(): boolean {
    return this.gone || this.ending !== null;
  }

  private finish(outcome: Outcome, reply = ""): void {
    const turn = this.inflight;
    if (turn === null) return;
    const usage = outcome.kind === "done" ? this.usage : null;
    const resolved = this.interaction.outcome(turn, outcome, reply);
    this.inflight = null;
    this.codexTurn = null;
    this.offered = [];
    this.cutting = false;
    this.steps = new Set();
    this.questions.clear();
    this.on({ t: "finished", turn, outcome: resolved, reply: resolved.kind === "native-required" || resolved.nativeUnavailable ? reply || this.draft || this.reply : reply, usage, at: this.now() });
    // A Stop ends the app-server too, as it does Claude Code: the next turn resumes the thread on a fresh one.
    if (this.ending === "stop") void this.remember(this.draft).then(() => this.close("wait"));
  }

  private exited(): void {
    this.gone = true;
    for (const waiting of this.pending.values()) waiting.reject({ code: -1, message: "codex app-server exited" });
    this.pending.clear();
    if (this.queued) this.inflight = this.queued.turn;
    this.queued = null;
    if (this.inflight !== null) {
      const words = this.tail.trim().split("\n").slice(-3).join("\n");
      this.finish(this.ending === "stop" ? { kind: "stopped" } : this.started ? { kind: "interrupted" } : { kind: "error", message: words || "Codex exited before it took the turn." });
    }
    this.on({ t: "exited" });
  }

  private keep(text: string): void {
    this.tail = (this.tail + text).slice(-TAIL_LIMIT);
  }

  private signal(signal: NodeJS.Signals): void {
    signalGroup(this.child, signal);
    this.killLater();
  }

  private killLater(): void {
    const timer = setTimeout(() => signalGroup(this.child, "SIGKILL"), END_GRACE_MS);
    this.child.once("exit", () => clearTimeout(timer));
  }
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

