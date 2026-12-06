// The connectors: host-side objects the sandbox reaches by RPC. None holds a third-party secret. Every third-party call
// is one `GatewayRpc.call`, so the gateway's menu, prices, ledger, approvals, and `gateway.call` counts apply to Code
// Mode exactly as they apply to a skill script; the credentials stay in the gateway Worker, which the sandbox cannot
// reach (no network, no bindings).
//
// The sandbox's API is derived from the gateway's menu (`GatewayRpc.operations()`): one connector per provider, one
// method per operation, its input schema from the operation's field checks. Adding an operation to the gateway adds a
// method here with no edit in this package.
//
// Every outcome is returned as a value, never thrown: Code Mode records a returned value and replays it, but a call
// that throws stays `executing` in its log and runs again on the replay after an approval, which for a paid call that
// may have run (`uncertain`) would pay twice. The prelude turns the failures into errors inside the sandbox.
import { CodemodeConnector, type ConnectorTool, type ConnectorTools } from "@cloudflare/codemode";
import type { CallOutcome, Decided, MenuEntry } from "../../gateway/src/contract";
import type { Env } from "./env";

export type JsonSchema = NonNullable<ConnectorTool["inputSchema"]>;

/** The most a connector returns inline. Code Mode records every connector result durably and fails the run past
 * 1,000,000 serialized characters, after the call already ran; a bigger upstream body (a DataForSEO list at limit 1000
 * can pass it) is stored and returned as a reference, because the call was already paid for. */
export const INLINE_LIMIT = 900_000;

/** A gateway hold, as the sandbox sees it and as `approvals.wait` records it. */
export interface Held {
  ticket: string;
  operation: string;
  priceUsd: number;
  approveUrl: string;
  message: string;
}

export interface StoredRef {
  ref: string;
  chars: number;
  preview: string;
}

/** What a provider method returns to the prelude. `held` makes the prelude wait; `denied`, `refused`, and `uncertain`
 * make it throw inside the sandbox, where the model's code fails at the call it made. */
export type Delivered =
  | { done: unknown }
  | { stored: StoredRef }
  | { held: Held }
  | { denied: { ticket: string; message: string } }
  | { refused: { error: string; message: string; problems: readonly string[] } }
  /** The request was sent and its answer lost; the provider may have run it. The message says not to repeat it
   * without checking. */
  | { uncertain: { charge: string; estimateUsd: number; message: string } }
  /** The provider answered with an error status; the message carries the start of its body. */
  | { failed: { status: number; message: string } };

/** How much of a stored result its reference shows, and of a provider's error body its message. */
export const PREVIEW_CHARS = 1000;

/** `approvals.wait`'s answer: approved, or why not (the ticket expired or was denied between the pause and the replay). */
export type Waited = { approved: true } | { approved: false; status: string };

/** One gateway call on the caller's behalf (machine, session, and the caller's run token bound by the ToolSession).
 * `redeem` is the ticket of an earlier hold of this same request (see `ApprovalsConnector`), else null. */
export type GatewayCall = (operation: string, task: Record<string, unknown>, redeem: string | null) => Promise<CallOutcome>;

export type GatewayDecision = (ticket: string) => Promise<Decided | null>;

/** Oversized results, in the ToolSession's own SQLite, immutable once written (so a replayed `results.read` is stable). */
export interface ResultStore {
  put(text: string): StoredRef;
  read(ref: string, from: number, to: number): string;
}

/** `keyword-ideas` -> `keywordIdeas`. */
export function methodName(operation: string): string {
  return operation.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

const RESERVED = new Set(["codemode", "approvals", "results"]);

/** A provider name usable as a sandbox binding, or null (then the provider is left out, and logged). */
export function providerGlobal(provider: string): string | null {
  return /^[a-z][a-z0-9]*$/.test(provider) && !RESERVED.has(provider) ? provider : null;
}

/** The JSON Schema of an operation's task: every param a property described by its check's sentence, the required ones
 * listed, nothing else allowed. Loose on types on purpose: the gateway validates, and its problems come back as text.
 * Built as mutable arrays: Code Mode's `JSONSchema7` does not take readonly ones. */
export function inputSchema(entry: MenuEntry): JsonSchema {
  return {
    type: "object",
    properties: Object.fromEntries(entry.params.map((p) => [p.name, { description: p.description }])),
    required: entry.params.filter((p) => p.required).map((p) => p.name),
    additionalProperties: false,
  };
}

/** A CallOutcome as the sandbox receives it: done -> inline or stored by size; every other kind maps to its own
 * variant, with the gateway's message (and problems) kept. */
export function delivered(outcome: CallOutcome, store: ResultStore): Delivered {
  switch (outcome.kind) {
    case "done": {
      const text = JSON.stringify(outcome.body) ?? "null";
      if (!outcome.ok) {
        return { failed: { status: outcome.status, message: `The provider answered HTTP ${outcome.status}: ${text.slice(0, PREVIEW_CHARS)}` } };
      }
      return text.length > INLINE_LIMIT ? { stored: store.put(text) } : { done: outcome.body };
    }
    case "held":
      return {
        held: { ticket: outcome.ticket, operation: outcome.operation, priceUsd: outcome.priceUsd, approveUrl: outcome.approveUrl, message: outcome.message },
      };
    case "denied":
      return { denied: { ticket: outcome.ticket, message: outcome.message } };
    case "refused":
      return { refused: { error: outcome.error, message: outcome.message, problems: outcome.problems } };
    case "uncertain":
      return { uncertain: { charge: outcome.charge, estimateUsd: outcome.estimateUsd, message: outcome.message } };
  }
}

/** One provider's operations. No method requires approval: the gateway decides per call, and a hold becomes a pause
 * through `approvals.wait` (see prelude.ts), so a call a grant covers never pauses. */
export class ProviderConnector extends CodemodeConnector<Env> {
  constructor(
    ctx: DurableObjectState,
    env: Env,
    private readonly provider: string,
    private readonly entries: readonly MenuEntry[],
    private readonly call: GatewayCall,
    private readonly store: ResultStore,
  ) {
    super(ctx, env);
  }

  name(): string {
    return this.provider;
  }

  protected instructions(): string {
    return `${this.provider}: ${this.entries.length} operations through the owner's gateway. Prices are the gateway's; a paid call may wait for the owner's passkey.`;
  }

  protected tools(): ConnectorTools {
    return Object.fromEntries(
      this.entries.map((e): [string, ConnectorTool] => [
        methodName(e.name),
        {
          description: `${e.summary}. Price: ${e.pricing}.`,
          inputSchema: inputSchema(e),
          execute: async (task) => delivered(await this.call(e.name, asTask(task), null), this.store),
        },
      ]),
    );
  }
}

/** What the prelude hands `approvals.redeem` after a pause: the hold and the exact request it held. */
export interface Redeem {
  held: Held;
  task: Record<string, unknown>;
}

/** The one durable pause point, and the one way past it. `wait` requires approval, so Code Mode pauses before it
 * runs; the ToolSession approves the pause only after the gateway recorded the owner's passkey decision for `ticket`.
 * Its body checks that decision again, so the pause can never be passed by a Code Mode approve alone. `redeem` then
 * runs the held request against that ticket and no other (`GatewayRpc.call(..., redeem: ticket)`), so the approval the
 * owner gave is the one spent, whatever else on the machine asks for the same request meanwhile. */
export class ApprovalsConnector extends CodemodeConnector<Env> {
  constructor(
    ctx: DurableObjectState,
    env: Env,
    private readonly decision: GatewayDecision,
    private readonly call: GatewayCall,
    private readonly store: ResultStore,
  ) {
    super(ctx, env);
  }

  name(): string {
    return "approvals";
  }

  protected instructions(): string {
    return "Internal: the provider methods call approvals.wait themselves when the owner must approve a paid call.";
  }

  protected tools(): ConnectorTools {
    return {
      wait: {
        description: "Pause until the owner decides a held call.",
        requiresApproval: true,
        execute: async (args): Promise<Waited> => {
          const decided = await this.decision((args as Held).ticket);
          return decided?.status === "approved" ? { approved: true } : { approved: false, status: decided?.status ?? "unknown" };
        },
      },
      // A second hold here means the ticket is no longer approved: the prelude throws, never waits again.
      redeem: {
        description: "Run a held call against the ticket the owner approved.",
        execute: async (args) => {
          const { held, task } = args as Redeem;
          return delivered(await this.call(held.operation, asTask(task), held.ticket), this.store);
        },
      },
    };
  }
}

/** Slices of a stored result: `results.read({ ref, from, to })`, at most INLINE_LIMIT characters per read. */
export class ResultsConnector extends CodemodeConnector<Env> {
  constructor(
    ctx: DurableObjectState,
    env: Env,
    private readonly store: ResultStore,
  ) {
    super(ctx, env);
  }

  name(): string {
    return "results";
  }

  protected instructions(): string {
    return "results.read({ ref, from, to }) returns characters [from, to) of a result too large to return inline.";
  }

  protected tools(): ConnectorTools {
    return {
      read: {
        description: `Characters [from, to) of a stored result, at most ${INLINE_LIMIT} per read.`,
        inputSchema: {
          type: "object",
          properties: { ref: { type: "string" }, from: { type: "integer", minimum: 0 }, to: { type: "integer", minimum: 0 } },
          required: ["ref", "from", "to"],
          additionalProperties: false,
        },
        execute: (args) => {
          const { ref, from, to } = args as { ref: unknown; from: unknown; to: unknown };
          if (typeof ref !== "string" || !Number.isInteger(from) || !Number.isInteger(to)) {
            throw new Error("results.read takes { ref: string, from: integer, to: integer }.");
          }
          return this.store.read(ref, from as number, to as number);
        },
      },
    };
  }
}

/** Every connector for one runtime: one per provider in the menu, then approvals and results. The set is a function
 * of the menu alone, so a ToolSession rebuilt after eviction configures the same connectors its paused executions began
 * with, which Code Mode requires at resume. */
export function connectorsFor(
  ctx: DurableObjectState,
  env: Env,
  menu: readonly MenuEntry[],
  call: GatewayCall,
  decision: GatewayDecision,
  store: ResultStore,
): CodemodeConnector<Env>[] {
  const byProvider = new Map<string, MenuEntry[]>();
  for (const entry of menu) {
    const name = providerGlobal(entry.provider);
    if (name === null) {
      console.warn(JSON.stringify({ event: "tools.provider_skipped", provider: entry.provider, operation: entry.name }));
      continue;
    }
    byProvider.set(name, [...(byProvider.get(name) ?? []), entry]);
  }
  return [
    ...[...byProvider].map(([provider, entries]) => new ProviderConnector(ctx, env, provider, entries, call, store)),
    new ApprovalsConnector(ctx, env, decision, call, store),
    new ResultsConnector(ctx, env, store),
  ];
}

/** The providers a menu yields, in the order `connectorsFor` builds their connectors. */
export function providersOf(menu: readonly MenuEntry[]): string[] {
  return [...new Set(menu.flatMap((e) => providerGlobal(e.provider) ?? []))];
}

function asTask(task: unknown): Record<string, unknown> {
  return typeof task === "object" && task !== null && !Array.isArray(task) ? (task as Record<string, unknown>) : {};
}
