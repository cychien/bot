// The connectors: host-side objects the sandbox reaches by RPC. None holds a third-party secret. Every third-party call
// is one `GatewayRpc.call`, so the gateway's menu, prices, ledger, approvals, and `gateway.call` counts apply to Code
// Mode exactly as they apply to a skill script; the credentials stay in the gateway Worker, which the sandbox cannot
// reach (no network, no bindings).
//
// The sandbox's API is derived from the gateway's menu (`GatewayRpc.operations()`): one connector per provider, one
// method per operation, its input schema from the operation's field checks. Adding an operation to the gateway adds a
// method here with no edit in this package.
import { type ConnectorTool, CodemodeConnector, type JsonSchema } from "@cloudflare/codemode";
import type { CallOutcome, Decided, MenuEntry } from "../../gateway/src/contract";

/** The most a connector returns inline. Code Mode records every connector result durably and caps each at 1,000,000
 * serialized characters; a bigger upstream body (a DataForSEO list at limit 1000 can pass it) is stored and returned
 * as a reference, because the call was already paid for and must not be lost to a size limit. */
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

/** What a provider method returns to the prelude. Refusals, denials, and uncertain calls throw: there is nothing to
 * wait for, and an uncertain call must never be sent again by code that did not decide to. */
export type Delivered = { done: unknown } | { stored: StoredRef } | { held: Held };

/** One gateway call on the session's behalf (machine, session, and the session's run token bound by the ToolSession).
 * `redeem` is the ticket of an earlier hold of this same request (see `ApprovalsConnector`), else null. */
export type GatewayCall = (operation: string, task: Record<string, unknown>, redeem: string | null) => Promise<CallOutcome>;

/** Oversized results, in the ToolSession's own SQLite, immutable once written (so a replayed `results.read` is stable). */
export interface ResultStore {
  put(text: string): StoredRef;
  read(ref: string, from: number, to: number): string;
}

/** `keyword-ideas` -> `keywordIdeas`. */
export function methodName(operation: string): string {
  throw new Error("not implemented");
}

/** A provider name usable as a sandbox global, or null (then the provider is left out, and logged). */
export function providerGlobal(provider: string): string | null {
  // /^[a-z][a-z0-9]*$/.test(provider) ? provider : null
  throw new Error("not implemented");
}

/** The JSON Schema of an operation's task: every param a property described by its check's sentence, the required ones
 * listed, nothing else allowed. Loose on types on purpose: the gateway validates, and its problems come back as text. */
export function inputSchema(entry: MenuEntry): JsonSchema {
  throw new Error("not implemented");
}

/** A CallOutcome as the sandbox receives it. done -> inline or stored; held -> held; denied and refused -> throw an
 * Error whose message is the gateway's (problems listed), so the model's code fails where the call was made;
 * uncertain -> throw "<operation> may have run (charge <id>, about <estimate> USD); its answer was lost. Do not repeat
 * it without checking.", because a replay must not turn one lost answer into a second paid request. */
export function delivered(outcome: CallOutcome, store: ResultStore): Delivered {
  throw new Error("not implemented");
}

/** One provider's operations. No method requires approval: the gateway decides per call, and a hold becomes a pause
 * through `approvals.wait` (see prelude.ts), so a call a grant covers never pauses. */
export class ProviderConnector extends CodemodeConnector {
  constructor(
    private readonly provider: string,
    private readonly entries: readonly MenuEntry[],
    private readonly call: GatewayCall,
    private readonly store: ResultStore,
  ) {
    super();
  }

  name(): string {
    return this.provider;
  }

  instructions(): string {
    // `${provider}: ${entries.length} operations through the owner's gateway. Prices are the gateway's; a paid call may
    //  wait for the owner's passkey. Await paid calls one at a time.`
    throw new Error("not implemented");
  }

  tools(): Record<string, ConnectorTool<Record<string, unknown>, Delivered>> {
    // Object.fromEntries(entries.map(e => [methodName(e.name), {
    //   description: `${e.summary} Price: ${e.pricing}.`,
    //   inputSchema: inputSchema(e),
    //   execute: async (task) => delivered(await this.call(e.name, task, null), this.store),
    // }]))
    throw new Error("not implemented");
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
 * owner gave is the one spent, whatever else on the box asks for the same request meanwhile. */
export class ApprovalsConnector extends CodemodeConnector {
  constructor(
    private readonly decision: (ticket: string) => Promise<Decided | null>,
    private readonly call: GatewayCall,
    private readonly store: ResultStore,
  ) {
    super();
  }

  name(): string {
    return "approvals";
  }

  instructions(): string {
    return "Internal: the provider methods call approvals.wait themselves when the owner must approve a paid call.";
  }

  tools(): {
    wait: ConnectorTool<Held, { approved: true }>;
    redeem: ConnectorTool<Redeem, Delivered>;
  } {
    // wait:   { requiresApproval: true,
    //           execute: async (held) => (await this.decision(held.ticket))?.status === "approved"
    //                                      ? { approved: true } : throw `ticket ${held.ticket} is not approved` }
    // redeem: { execute: async ({ held, task }) => delivered(await this.call(held.operation, task, held.ticket), this.store) }
    //         (a second hold here means the ticket is no longer approved: throw, never wait again)
    throw new Error("not implemented");
  }
}

/** Slices of a stored result: `results.read({ ref, from, to })`, at most INLINE_LIMIT characters per read. */
export class ResultsConnector extends CodemodeConnector {
  constructor(private readonly store: ResultStore) {
    super();
  }

  name(): string {
    return "results";
  }

  instructions(): string {
    return "results.read({ ref, from, to }) returns characters [from, to) of a result too large to return inline.";
  }

  tools(): Record<string, ConnectorTool<{ ref: string; from: number; to: number }, string>> {
    throw new Error("not implemented");
  }
}

/** Every connector for one runtime: one per provider in the menu, then approvals and results. The set is a function
 * of the menu alone, so a ToolSession rebuilt after eviction configures the same connectors its paused executions began
 * with, which Code Mode requires at resume. */
export function connectorsFor(menu: readonly MenuEntry[], call: GatewayCall, decision: (ticket: string) => Promise<Decided | null>, store: ResultStore): CodemodeConnector[] {
  throw new Error("not implemented");
}
