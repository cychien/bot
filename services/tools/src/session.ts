// The ToolSession: one Agent (a Durable Object) per caller, holding its Code Mode runtime. Claude Code reaches it as a
// remote MCP server with three tools:
//
//   run({ code, wait_s })        execute the model's function in a fresh sandbox; a paid call the gateway holds pauses
//                                the execution durably, and run waits up to wait_s for the owner's passkey decision
//   resume({ execution, wait_s }) wait for a paused execution's decision; approved -> replay to completion
//   budget({ cap_usd, basis })    ask the owner (passkey) to let this caller spend up to cap_usd without per-call
//                                approval: a gateway grant whose run token stays in this object, never on the machine
//
// Keyed by (owner, machine, session), not by MCP transport session: a resumed Claude Code process opens a new MCP
// connection, and must still find the executions it paused.
import {
  type CodemodeRuntimeHandle,
  createCodemodeRuntime,
  DynamicWorkerExecutor,
  type PendingAction,
  type ProxyToolOutput,
} from "@cloudflare/codemode";
import { Agent } from "agents";
import type { MenuEntry, OnBehalf } from "../../gateway/src/contract";
import type { ResultStore } from "./connectors";
import type { Env } from "./env";
import type { JsonRpcReply, ToolSurface } from "./mcp";

/** Who is calling, as `caller()` in index.ts established it from the bot token. `owner` is always the one owner today
 * and is carried so a second owner would get separate objects. `session` is null for interactive Claude Code, whose
 * machine shares one ToolSession. */
export interface Caller {
  owner: string;
  machine: string;
  session: string | null;
}

export interface RunInput {
  code: string;
  /** How long to wait for an owner's decision before answering `waiting`; 0..120, default 30. */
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

export const MAX_WAIT_S = 120;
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
Inside it, each provider is an object with one method per operation (for example dataforseo.keywordIdeas({...})).
Find operations with await codemode.search("...") and await codemode.describe("provider.method").
The sandbox has no network and no credentials; the owner's gateway makes every call, prices it, and counts it.
A paid call may need the owner's passkey: run then answers "waiting" and the owner gets a notice. Call resume to wait.
Before many paid calls, ask once with budget({ cap_usd, basis }) so they run without per-call approval.
Await paid calls one at a time (no Promise.all over them). For time or randomness use codemode.step("name", () => Date.now()).
Prefer one run that returns more over many small runs. Return small results; a result over ${RESULT_LIMIT} characters is cut.`;

export class ToolSession extends Agent<Env> {
  private runtime: CodemodeRuntimeHandle | null = null;
  private menu: MenuEntry[] | null = null;

  /** One MCP message from the Worker. Named apart from `Agent.mcp`, an instance property that would shadow an RPC
   * method of that name. The first call in an object's life binds it to its caller (stored), and a later call from
   * another owner, machine, or session is refused: the object name already encodes them, this is the check. */
  async answerMcp(message: unknown, caller: Caller): Promise<JsonRpcReply | null> {
    // bind(caller); return answer(message, this.surface(caller))
    throw new Error("not implemented");
  }

  private surface(caller: Caller): ToolSurface {
    // { name: "tools", version, instructions: INSTRUCTIONS, tools: [run, resume, budget] with JSON schemas,
    //   call: (name, args) -> parse args (boundary) -> this.run | this.resume | this.budget -> ToolAnswer }
    throw new Error("not implemented");
  }

  /** The runtime, built once per object life from the menu this object keeps.
   *
   * Code Mode requires every connector an execution started with to exist when it resumes, possibly after an eviction
   * and a gateway deploy that renamed or removed an operation. So the object stores the union of every menu it has
   * seen (table `menu(name PRIMARY KEY, entry)`, rows only added), and builds connectors from that: an operation the
   * gateway dropped still has a method here, and calling it gets the gateway's `unknown_operation` as a value, never a
   * broken replay. */
  private async ensureRuntime(caller: Caller): Promise<CodemodeRuntimeHandle> {
    // fresh = await env.GATEWAY.operations(); INSERT OR REPLACE each entry into menu; this.menu = SELECT entry FROM menu
    // connectors = connectorsFor(this.ctx, this.env, menu, (op, task, redeem) => env.GATEWAY.call(op, task,
    //   this.onBehalf(caller), "tools", redeem), (ticket) => env.GATEWAY.decision(ticket, caller.machine), this.store())
    // this.runtime ??= createCodemodeRuntime({ ctx: this.ctx, name: "tools", maxExecutions: MAX_EXECUTIONS,
    //   executor: new DynamicWorkerExecutor({ loader: env.LOADER, timeout: PASS_TIMEOUT_MS, globalOutbound: null }),
    //   connectors, transformResult: cut to RESULT_LIMIT })
    // schedule expirePaused({ maxAgeMs: PAUSED_TTL_MS }) once a day while paused executions exist
    throw new Error("not implemented");
  }

  async run(input: RunInput, caller: Caller): Promise<RunOutcome> {
    // runtime = ensureRuntime(caller)
    // providers = distinct providerGlobal(e.provider) of menu
    // result = await runtime.execute({ code: wrapProgram(input.code, providers) })
    // return this.conclude(result, caller, Date.now() + clamp(input.wait_s ?? DEFAULT_WAIT_S, 0, MAX_WAIT_S) * 1000)
    throw new Error("not implemented");
  }

  async resume(input: ResumeInput, caller: Caller): Promise<RunOutcome> {
    // pending = await runtime.pending(input.execution); empty -> the execution is not paused: report its final state
    // return this.conclude({ status: "paused", executionId: input.execution, pending }, caller, deadline)
    throw new Error("not implemented");
  }

  async budget(input: BudgetInput, caller: Caller): Promise<BudgetOutcome> {
    // answer: GrantAnswer = await env.GATEWAY.requestGrant({ run: `tools:${caller.session ?? caller.machine}`,
    //   label: input.basis, capUsd: input.cap_usd, basis: input.basis }, this.onBehalf(caller), "tools")
    // store answer.runToken (SQL, replaces an earlier one); the gateway announces the grant on the phase's channel
    // return { grant, status: "pending", approveUrl, message: "The owner allows it with a passkey; until then paid calls
    //          ask one by one." }
    throw new Error("not implemented");
  }

  /** Drive an execution result to an answer. The only place Code Mode's approve/reject is called, and only on the
   * gateway's recorded decision for the ticket the pause names:
   *
   *   loop:
   *     completed -> { completed, result, logs }        error -> { failed, error, logs }
   *     paused: held = waitingOn(result.pending) (the one approvals.wait; anything else -> failed "unexpected pause")
   *       d = await env.GATEWAY.decision(held.ticket, caller.machine)
   *       approved          -> result = await runtime.approve({ executionId }); continue   (replay, then on)
   *       denied | expired  -> ended = await runtime.reject({ executionId, seq }); ended ? return { denied }
   *                            : report the execution's final state (an approve won the race)
   *       pending, now < deadline -> sleep POLL_MS; continue
   *       pending           -> return { waiting, approval: held }
   *
   * Idempotent: two resumes racing on one execution both read the same decision; the second approve answers an error
   * that the execution is not paused, and the loop reports its final state. */
  private async conclude(result: ProxyToolOutput, caller: Caller, deadline: number): Promise<RunOutcome> {
    throw new Error("not implemented");
  }

  private waitingOn(pending: readonly PendingAction[]): PendingAction | null {
    // the single pending action with connector "approvals" and method "wait", else null
    throw new Error("not implemented");
  }

  private onBehalf(caller: Caller): OnBehalf {
    // { machine: caller.machine, session: caller.session, agent: null, runToken: stored run token ?? null }
    throw new Error("not implemented");
  }

  private store(): ResultStore {
    // results(ref TEXT, part INTEGER, chunk TEXT, PRIMARY KEY (ref, part)), chunks under the 2 MB row limit
    throw new Error("not implemented");
  }
}
