// The ToolSession: one Agent (a Durable Object) per caller, holding its Code Mode runtime. Claude Code reaches it as a
// remote MCP server with three tools:
//
//   run({ code, wait_s })        execute the model's function in a fresh sandbox; a paid call the gateway holds pauses
//                                the execution durably, and run waits up to wait_s for the owner's passkey decision
//   resume({ execution, wait_s }) wait for a paused execution's decision; approved -> replay to completion
//   budget({ cap_usd, basis })    ask the owner (passkey) to let this caller spend up to cap_usd without per-call
//                                approval: a gateway grant whose run token stays in this object, never on the machine
//
// Keyed by (owner, machine, credential, session), not by MCP transport session: a resumed Claude Code process opens a
// new MCP connection, and must still find the executions it paused.
import { createHash } from "node:crypto";
import { accountId } from "../../gateway/src/identity";
import {
  type CodemodeRuntimeHandle,
  createCodemodeRuntime,
  DynamicWorkerExecutor,
  type ExecutionState,
  type PendingAction,
  type ProxyToolOutput,
} from "@cloudflare/codemode";
import { Agent } from "agents";
import { z } from "zod";
import type { MenuEntry, OnBehalf } from "../../gateway/src/contract";
import { connectorsFor, type Held, providersOf, type ResultStore } from "./connectors";
import type { Env } from "./env";
import { answer, FORBIDDEN, failure, idOf, type JsonRpcReply, type ToolAnswer, type ToolSpec, type ToolSurface } from "./mcp";
import { APPROVALS, wrapProgram } from "./prelude";
import { sqlResults } from "./results";

/** Who is calling, as `caller()` in index.ts established it from the bot token. `credential` is the bot token's SHA-256: the gateway
 * refuses a call whose credential it revoked, and a token reissued under the same machine name gets a new ToolSession,
 * never the old one's executions, results, or grant. `session` is null for interactive Claude Code, whose machine
 * shares one ToolSession. */
export interface Caller {
  owner: string;
  machine: string;
  credential: string;
  session: string | null;
}

export interface RunInput {
  code: string;
  /** How long to wait for an owner's decision before answering `waiting`; 0..MAX_WAIT_S, default 30. */
  wait_s?: number;
}

export interface ResumeInput {
  execution: string;
  wait_s?: number;
}

export interface BudgetInput {
  cap_usd: number;
  basis: string;
}

/** What `run` and `resume` answer. `waiting` is not a failure: the owner has the approval notice; the model decides
 * whether to wait (resume) or do something else first. */
export type RunOutcome =
  | { status: "completed"; execution: string; result: unknown; logs: string[] }
  | { status: "waiting"; execution: string; approval: { ticket: string; operation: string; priceUsd: number; approveUrl: string }; message: string }
  | { status: "denied"; execution: string; ticket: string; message: string }
  | { status: "failed"; execution: string; error: string; logs: string[] };

export type BudgetOutcome = { grant: string; status: "pending"; approveUrl: string; message: string };

// Claude Code abandons an MCP request after 60 s; the wait ends well before, leaving room for the replay.
export const MAX_WAIT_S = 45;
export const DEFAULT_WAIT_S = 30;
export const POLL_MS = 1000;
/** What a completed run returns to the model at most; the rest is cut with a note. Results are for a model's context. */
export const RESULT_LIMIT = 50_000;
/** Terminal executions kept per caller (Code Mode's default is 50, too few for a long session). */
export const MAX_EXECUTIONS = 500;
/** Above the gateway's slowest call: a pass that times out still finishes its host call, and the model would be told
 * the run failed after it was paid for. */
export const PASS_TIMEOUT_MS = 120_000;
/** Paused executions nobody decided are never pruned by Code Mode; the object expires them from its own schedule. */
export const PAUSED_TTL_MS = 24 * 3600_000;

export const INSTRUCTIONS = `Run JavaScript against the owner's third-party services. Call run with code that is an async arrow function.
Inside it, each provider is an object with one method per operation (for example gmail.gmailSearch({q: "is:unread"})).
Find operations with await codemode.search("...") and await codemode.describe("provider.method").
The sandbox has no network and no credentials; the owner's gateway makes every call, prices it, and counts it.
A paid call may need the owner's passkey: run then answers "waiting" and the owner gets a notice. Call resume to wait.
Before many paid calls, ask once with budget({ cap_usd, basis }) so they run without per-call approval.
Prefer awaiting paid calls one at a time: under Promise.all each held call still needs its own approval, one after another.
For time or randomness use codemode.step("name", () => Date.now()); everything else must be deterministic, because an approved run replays.
A result too large to return inline comes back as { ref, chars, preview }; read slices with results.read({ ref, from, to }).
Prefer bulk endpoints. Chain deterministic reads in one run, passing IDs and pages in code. Filter, join and aggregate there. Return only requested fields, coverage and failures. Stop for judgment or separately reviewed writes. Results over ${RESULT_LIMIT} characters are cut.`;

/** How often the expiry sweep runs while any execution is paused. */
export const SWEEP_EVERY_S = 6 * 3600;
export const VERSION = "1.0.0";

const RunArgs = z.strictObject({
  code: z.string().min(1).describe("JavaScript: an async arrow function (or statements) using the provider objects."),
  wait_s: z.number().min(0).max(MAX_WAIT_S).optional().describe(`Seconds to wait for an owner's decision (default ${DEFAULT_WAIT_S}).`),
});
const ResumeArgs = z.strictObject({
  execution: z.string().min(1).describe("The execution id that run or resume answered."),
  wait_s: z.number().min(0).max(MAX_WAIT_S).optional().describe(`Seconds to wait for an owner's decision (default ${DEFAULT_WAIT_S}).`),
});
const BudgetArgs = z.strictObject({
  cap_usd: z.number().positive().describe("The most this session may spend without asking per call, in USD."),
  basis: z.string().min(1).describe("What the money is for, as the owner will read it."),
});

function spec(name: string, description: string, schema: z.ZodType): ToolSpec {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(schema);
  return { name, description, inputSchema };
}

export const TOOLS: readonly ToolSpec[] = [
  spec(
    "run",
    "Run JavaScript against the bot's connected Gmail, Google Calendar, and Google Drive through the gateway. Find operations with codemode.search. Combine dependent reads in one program and return a compact answer.",
    RunArgs,
  ),
  spec("resume", "Wait for the owner's decision on a paused execution, and finish it once approved.", ResumeArgs),
  spec("budget", "Ask the owner to let this session spend up to cap_usd without per-call approval.", BudgetArgs),
];

/** Where an execution stands, read back from Code Mode: its output, or the states its output has no word for. */
type Step =
  | ProxyToolOutput
  | { status: "rejected"; executionId: string; error: string; held: Held | null }
  | { status: "running"; executionId: string };

export function cut(result: unknown): unknown {
  const text = JSON.stringify(result);
  if (text === undefined || text.length <= RESULT_LIMIT) return result;
  return `${text.slice(0, RESULT_LIMIT)}\n[cut: the result was ${text.length} characters; return less from the run]`;
}

function cutLogs(logs: readonly string[] | undefined): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const line of logs ?? []) {
    if (used + line.length > RESULT_LIMIT) {
      kept.push(`[cut: ${(logs ?? []).length - kept.length} more log lines]`);
      break;
    }
    kept.push(line);
    used += line.length;
  }
  return kept;
}

function waitUntil(wait_s: number | undefined): number {
  return Date.now() + (wait_s ?? DEFAULT_WAIT_S) * 1000;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Runs the same program again in the isolate it had, as Cloudflare charges for each one once a day. */
function sharing(loader: WorkerLoader, machine: string): WorkerLoader {
  return {
    get: (name, code) => loader.get(name, code),
    load: (code) => loader.get(`${machine}:${digest(JSON.stringify(code.modules))}`, () => code),
  };
}

function lastWait(state: ExecutionState): Held | null {
  const waits = state.log.filter((e) => e.connector === APPROVALS && e.method === "wait");
  return (waits.at(-1)?.args as Held | undefined) ?? null;
}

export class ToolSession extends Agent<Env> {
  private runtime: CodemodeRuntimeHandle | null = null;
  private providers: string[] = [];
  private builtFrom = "";
  private results: ResultStore | null = null;

  async onStart(): Promise<void> {
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS bound (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, machine TEXT NOT NULL,
        credential TEXT NOT NULL, session TEXT);
      CREATE TABLE IF NOT EXISTS menu (name TEXT PRIMARY KEY, entry TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS run_token (id INTEGER PRIMARY KEY CHECK (id = 1), grant_id TEXT NOT NULL, token TEXT NOT NULL)`);
  }

  /** One MCP message from the Worker. Named apart from `Agent.mcp`, an instance property that would shadow an RPC
   * method of that name. The first call in an object's life binds it to its caller (stored), and a later call from
   * another owner, machine, credential, or session is refused: the object name already encodes them, this is the check. */
  async answerMcp(message: unknown, caller: Caller): Promise<JsonRpcReply | null> {
    if (!this.bind(caller)) return failure(idOf(message), FORBIDDEN, "This tool session belongs to another caller.");
    return answer(message, this.surface());
  }

  private bind(caller: Caller): boolean {
    const sql = this.ctx.storage.sql;
    sql.exec(
      "INSERT OR IGNORE INTO bound (id, owner, machine, credential, session) VALUES (1, ?, ?, ?, ?)",
      caller.owner,
      caller.machine,
      caller.credential,
      caller.session,
    );
    const b = this.boundCaller();
    return b !== null && b.owner === caller.owner && b.machine === caller.machine && b.credential === caller.credential && b.session === caller.session;
  }

  private boundCaller(): Caller | null {
    const row = this.ctx.storage.sql
      .exec<{ owner: string; machine: string; credential: string; session: string | null }>("SELECT owner, machine, credential, session FROM bound")
      .toArray()[0];
    return row ? { owner: row.owner, machine: row.machine, credential: row.credential, session: row.session } : null;
  }

  private surface(): ToolSurface {
    return {
      name: "tools",
      version: VERSION,
      instructions: INSTRUCTIONS,
      tools: TOOLS,
      call: async (name, args) => {
        if (name === "run") return this.reply(await this.run(RunArgs.parse(args)));
        if (name === "resume") return this.reply(await this.resume(ResumeArgs.parse(args)));
        return this.reply(await this.budget(BudgetArgs.parse(args)));
      },
    };
  }

  private reply(outcome: RunOutcome | BudgetOutcome): ToolAnswer {
    const isError = "status" in outcome && (outcome.status === "failed" || outcome.status === "denied");
    return { text: JSON.stringify(outcome), structured: outcome, isError };
  }

  /** The union of every menu this object has seen, refreshed from the gateway when asked or when none is stored. */
  private async menu(refresh: boolean): Promise<MenuEntry[]> {
    const sql = this.ctx.storage.sql;
    if (refresh || sql.exec("SELECT 1 FROM menu LIMIT 1").toArray().length === 0) {
      try {
        const entries = await this.env.GATEWAY.operations();
        for (const retired of ["google", "dataforseo"]) {
          if (!entries.some((entry) => entry.provider === retired)) sql.exec("DELETE FROM menu WHERE json_extract(entry, '$.provider') = ?", retired);
        }
        for (const entry of entries) {
          sql.exec("INSERT OR REPLACE INTO menu (name, entry) VALUES (?, ?)", entry.name, JSON.stringify(entry));
        }
      } catch (err) {
        if (sql.exec("SELECT 1 FROM menu LIMIT 1").toArray().length === 0) throw err;
        console.warn(JSON.stringify({ event: "tools.menu_stale", error: String(err) }));
      }
    }
    return sql.exec<{ entry: string }>("SELECT entry FROM menu ORDER BY name").toArray().map((r) => JSON.parse(r.entry) as MenuEntry);
  }

  /** The runtime, rebuilt whenever the menu this object keeps changes.
   *
   * Code Mode requires every connector an execution started with to exist when it resumes, possibly after an eviction
   * and a gateway deploy that renamed or removed an operation. So the object stores the union of every menu it has
   * seen except for retired shared credentials, and builds connectors from that: an operation the
   * gateway dropped still has a method here, and calling it gets the gateway's `unknown_operation` as a value, never a
   * broken replay. `run` refreshes the menu; `resume` and the sweep use what is stored. */
  private async ensureRuntime(refresh: boolean): Promise<CodemodeRuntimeHandle> {
    const menu = await this.menu(refresh);
    const signature = menu.map((entry) => JSON.stringify(entry)).join("\n");
    if (this.runtime && signature === this.builtFrom) return this.runtime;
    const store = this.store();
    const connectors = connectorsFor(
      this.ctx,
      this.env,
      menu,
      (operation, task, redeem) => this.env.GATEWAY.call(operation, task, this.onBehalf(), "tools", redeem),
      (ticket) => this.decision(ticket),
      store,
    );
    this.providers = providersOf(menu);
    this.builtFrom = signature;
    this.runtime = createCodemodeRuntime({
      ctx: this.ctx,
      name: "tools",
      maxExecutions: MAX_EXECUTIONS,
      executor: new DynamicWorkerExecutor({ loader: sharing(this.env.LOADER, this.machine()), timeout: PASS_TIMEOUT_MS, globalOutbound: null }),
      connectors,
    });
    return this.runtime;
  }

  async run(input: RunInput): Promise<RunOutcome> {
    const [runtime, permit] = await Promise.all([
      this.ensureRuntime(true),
      this.env.GATEWAY.countToolProgram(this.onBehalf(), `run:${this.machine()}:${digest(input.code)}`).catch(() => null),
    ]);
    const deadline = waitUntil(input.wait_s);
    if (permit?.ok === false) return { status: "failed", execution: "", error: permit.message, logs: [] };
    return this.conclude(await runtime.execute({ code: wrapProgram(input.code, this.providers) }), deadline);
  }

  async resume(input: ResumeInput): Promise<RunOutcome> {
    await this.ensureRuntime(false);
    const deadline = waitUntil(input.wait_s);
    const step = await this.current(input.execution);
    if (!step) return { status: "failed", execution: input.execution, error: `No execution ${input.execution} in this session.`, logs: [] };
    return this.conclude(step, deadline);
  }

  async budget(input: BudgetInput): Promise<BudgetOutcome> {
    const who = this.owner();
    const answer = await this.env.GATEWAY.requestGrant(
      { run: `tools:${who.session ?? who.machine}`, label: input.basis, capUsd: input.cap_usd, basis: input.basis },
      this.onBehalf(),
      "tools",
    );
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO run_token (id, grant_id, token) VALUES (1, ?, ?)", answer.grant, answer.runToken);
    return {
      grant: answer.grant,
      status: "pending",
      approveUrl: answer.approveUrl,
      message: "The owner allows it with a passkey; until then paid calls ask one by one.",
    };
  }

  /** Expires executions paused longer than PAUSED_TTL_MS, which Code Mode never prunes; scheduled while any is paused. */
  async sweepPaused(): Promise<void> {
    const runtime = await this.ensureRuntime(false);
    const expired = await runtime.expirePaused({ maxAgeMs: PAUSED_TTL_MS });
    if (expired.length > 0) console.log(JSON.stringify({ event: "tools.paused_expired", executions: expired }));
    if ((await runtime.pending()).length > 0) return;
    for (const s of await this.listSchedules({ type: "interval" })) {
      if (s.callback === "sweepPaused") await this.cancelSchedule(s.id);
    }
  }

  /** Drive an execution to an answer. The only place Code Mode's approve/reject is called, and only on the gateway's
   * recorded decision for the ticket the pause names:
   *
   *   completed -> { completed, result, logs }        error -> { failed, error, logs }
   *   paused on approvals.wait(held): d = GATEWAY.decision(held.ticket)
   *     approved (or used)  -> approve: replay, then on
   *     denied | expired    -> reject; ended ? { denied } : read the execution again (an approve won the race)
   *     pending             -> before the deadline poll; after it { waiting, approval: held }
   *   running (another call is replaying it) -> poll until the deadline
   *
   * Idempotent: two resumes racing on one execution both read the same decision; the second approve answers an error
   * that the execution is not paused, and the loop reads where the execution stands and goes on from there. */
  private async conclude(first: Step, deadline: number): Promise<RunOutcome> {
    const runtime = this.runtime!;
    let step: Step | null = first;
    for (;;) {
      if (!step) return { status: "failed", execution: first.executionId, error: "The execution disappeared.", logs: [] };
      const execution = step.executionId;
      switch (step.status) {
        case "completed":
          return { status: "completed", execution, result: cut(step.result), logs: cutLogs(step.logs) };
        case "error":
          return { status: "failed", execution, error: step.error, logs: cutLogs(step.logs) };
        case "rejected":
          return step.held
            ? { status: "denied", execution, ticket: step.held.ticket, message: `${step.held.operation} was not approved; the run ended there.` }
            : { status: "failed", execution, error: step.error, logs: [] };
        case "running":
          if (Date.now() >= deadline) {
            return { status: "failed", execution, error: "Another call is still running this execution; call resume again.", logs: [] };
          }
          await scheduler.wait(POLL_MS);
          step = await this.current(execution);
          continue;
      }
      const action = this.waitingOn(step.pending);
      if (!action) return { status: "failed", execution, error: "The execution paused somewhere no approval can pass.", logs: [] };
      const held = action.args as Held;
      const status = (await this.decision(held.ticket))?.status ?? "unknown";
      if (status === "approved" || status === "used") {
        const replayed = await runtime.approve({ executionId: execution });
        if (replayed.status !== "error") {
          step = replayed;
          continue;
        }
        step = await this.current(execution);
        if (step?.status === "paused" && this.waitingOn(step.pending)?.seq === action.seq) {
          return { status: "failed", execution, error: replayed.error, logs: [] };
        }
        continue;
      }
      if (status === "pending") {
        if (Date.now() >= deadline) {
          await this.scheduleEvery(SWEEP_EVERY_S, "sweepPaused");
          const { ticket, operation, priceUsd, approveUrl } = held;
          return {
            status: "waiting",
            execution,
            approval: { ticket, operation, priceUsd, approveUrl },
            message: `${held.message} Call resume with this execution to wait for the owner's decision.`,
          };
        }
        await scheduler.wait(POLL_MS);
        step = await this.current(execution);
        continue;
      }
      if (await runtime.reject({ executionId: execution, seq: action.seq })) {
        return { status: "denied", execution, ticket: held.ticket, message: `${held.operation} was not approved (${status}); the run ended there.` };
      }
      step = await this.current(execution);
    }
  }

  /** Where an execution stands now, or null when this session has no such execution. */
  private async current(execution: string): Promise<Step | null> {
    const runtime = this.runtime!;
    const pending = await runtime.pending(execution);
    if (pending.length > 0) return { status: "paused", executionId: execution, pending };
    const state = (await runtime.executions(MAX_EXECUTIONS)).find((e) => e.id === execution);
    if (!state) return null;
    switch (state.status) {
      case "completed":
        return { status: "completed", executionId: execution, result: state.result, logs: state.logs };
      case "rejected":
        return { status: "rejected", executionId: execution, error: state.error ?? "Rejected.", held: lastWait(state) };
      case "running":
      case "paused":
        return { status: "running", executionId: execution };
      default:
        return { status: "error", executionId: execution, error: state.error ?? `The execution ended ${state.status}.`, logs: state.logs };
    }
  }

  private waitingOn(pending: readonly PendingAction[]): PendingAction | null {
    return pending.find((p) => p.connector === APPROVALS && p.method === "wait") ?? null;
  }

  private decision(ticket: string) {
    const who = this.owner();
    return this.env.GATEWAY.decision(ticket, who.machine, accountId(who.owner));
  }

  private owner(): Caller {
    const who = this.boundCaller();
    if (!who) throw new Error("This tool session has no caller yet.");
    return who;
  }

  private machine(): string {
    const { owner, machine } = this.owner();
    return `${owner}:${machine}`;
  }

  private onBehalf(): OnBehalf {
    const who = this.owner();
    const token = this.ctx.storage.sql.exec<{ token: string }>("SELECT token FROM run_token").toArray()[0]?.token ?? null;
    return { account: accountId(who.owner), machine: who.machine, credential: who.credential, session: who.session, agent: null, runToken: token };
  }

  private store(): ResultStore {
    this.results ??= sqlResults(this.ctx.storage.sql, Date.now);
    return this.results;
  }
}
