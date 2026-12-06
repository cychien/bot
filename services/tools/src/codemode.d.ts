// Minimal ambient types for `@cloudflare/codemode` and `agents`, which are not installed in this repository and could
// not be fetched offline. They cover only what the tools calls, shaped after Cloudflare's Code Mode docs
// (how-it-works, durable-runtime, api-reference, 2026-12-04). Code Mode is experimental: when the packages are added,
// delete this file and let the real types fail the build where these guessed wrong.

declare module "@cloudflare/codemode" {
  import type { DurableObject } from "cloudflare:workers";

  export type JsonSchema = { readonly [key: string]: unknown };

  export interface ConnectorTool<Input = Record<string, unknown>, Output = unknown> {
    description: string;
    inputSchema: JsonSchema;
    execute(input: Input): Promise<Output>;
    /** Pause the execution before this method runs, until `approve` (cannot be combined with replay "reexecute"). */
    requiresApproval?: boolean;
    /** On replay, return the recorded result ("log", the default) or run the method again ("reexecute"). */
    replay?: "log" | "reexecute";
    revert?(input: Input, result: Output): Promise<void>;
  }

  export abstract class CodemodeConnector {
    abstract name(): string;
    abstract instructions(): string;
    abstract tools(): Record<string, ConnectorTool<any, any>>;
  }

  export interface Executor {}

  export interface DynamicWorkerExecutorOptions {
    loader: WorkerLoader;
    /** Per execution pass; the default is 60,000 ms. */
    timeout?: number;
    /** null (the default) blocks fetch() and connect() in the sandbox. */
    globalOutbound?: Fetcher | null;
    modules?: Record<string, string>;
    bindings?: Record<string, unknown>;
  }

  export class DynamicWorkerExecutor implements Executor {
    constructor(options: DynamicWorkerExecutorOptions);
  }

  export interface PendingAction {
    executionId: string;
    seq: number;
    connector: string;
    method: string;
    args: unknown;
  }

  export type ExecuteResult =
    | { status: "completed"; executionId: string; result: unknown; logs?: string[] }
    | { status: "paused"; executionId: string; pending: PendingAction }
    | { status: "error"; executionId: string; error: string; logs?: string[] };

  export interface CodemodeRuntimeOptions {
    ctx: DurableObjectState;
    executor: Executor;
    connectors: CodemodeConnector[];
    name?: string;
    /** The default is 50. */
    maxExecutions?: number;
    transformResult?: (result: unknown) => unknown;
  }

  /** The handle createCodemodeRuntime returns (the docs show its methods, not its type's name). */
  export interface CodemodeRuntimeHandle {
    execute(input: { code: string }): Promise<ExecuteResult>;
    pending(executionId?: string): Promise<PendingAction[]>;
    approve(input: { executionId: string }): Promise<ExecuteResult>;
    reject(input: { executionId: string; seq: number }): Promise<ExecuteResult>;
    rollback(input: { executionId: string }): Promise<void>;
    expirePaused(olderThanMs?: number): Promise<number>;
  }

  export function createCodemodeRuntime(options: CodemodeRuntimeOptions): CodemodeRuntimeHandle;

  /** The Durable Object facet that stores executions; the Worker entry must export it. */
  export class CodemodeRuntime extends DurableObject {}
}

declare module "agents" {
  import type { DurableObject } from "cloudflare:workers";

  export class Agent<Env = unknown, State = unknown> extends DurableObject<Env> {
    readonly name: string;
    readonly state: State;
    setState(state: State): void;
  }
}
