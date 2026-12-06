// What the gateway offers another Worker over a service binding, and the types both sides speak. This file imports
// nothing, so a bound Worker (the land relay, the tools, the bot) imports its types without pulling the gateway's
// code into its build. `GatewayRpc` in rpc.ts implements `GatewayContract`, so a method changed on one side fails the
// other's typecheck.

export type Access = "read" | "write";
export type Level = "read" | "write";

/** What a caller gets back. `bot` is the App's login (`<slug>[bot]`), which land uses to know its own comments. */
export interface Minted {
  token: string;
  expires_at: string;
  bot: string;
  repo: string;
  access: Access;
  permissions: Readonly<Record<string, Level>>;
}

export type Refusal =
  | { status: 400; error: "invalid_params"; message: string }
  | { status: 404; error: "not_installed"; message: string }
  | { status: 409; error: "not_gated"; message: string }
  | { status: 502; error: "upstream_unreachable" | "upstream_error"; message: string }
  | { status: 503; error: "not_configured"; message: string };

/** The Workers allowed to bind the gateway, by the name their calls are recorded under. */
export type RpcCaller = "relay" | "tools" | "chat";

/** Who a call is made for. `machine` is the name of the gateway token the box authenticated with (the box Claude Code
 * runs on), never a name the caller made up: the bound Worker resolved it with `machineToken` first. */
export interface OnBehalf {
  machine: string;
  session: string | null;
  agent: string | null;
  /** The run token of a grant the session holds. The tools keeps it in Cloudflare; a box never sees it. */
  runToken: string | null;
}

/** One parameter of a menu operation, described for a model: the check's own message is the description. */
export interface Param {
  name: string;
  required: boolean;
  description: string;
}

/** One operation of the closed menu, as a bound Worker shows it. Prices stay the gateway's: `pricing` is prose. */
export interface MenuEntry {
  name: string;
  provider: string;
  method: "GET" | "POST";
  summary: string;
  pricing: string;
  params: readonly Param[];
}

export interface GrantView {
  id: string;
  status: "pending" | "active" | "ended";
  capUsd: number;
  spentUsd: number;
}

/** What one call came to. Exactly one ledger decision was made for it (`Ledger.begin`), whichever transport asked:
 * the HTTP route maps this to status codes, the RPC returns it as is.
 *
 * - done: the upstream answered (ok or not); a charge was reserved and is settled after the answer.
 * - held: nothing ran; a ticket waits for the owner's passkey. The same call again redeems it once approved.
 * - denied: the owner denied this exact request; it stays denied for the ticket's lifetime.
 * - refused: the request never reached the ledger (unknown operation, bad params, no credentials), the redeemed ticket
 *   does not match, or the connection to the upstream failed before the request was sent; nothing ran or was charged.
 * - uncertain: the request was sent and its answer was lost (a reset or a timeout after sending). The provider may have
 *   run it, so the reservation stays charged at the estimate, the `gateway.call` row records `ok = null`, and nobody
 *   sends it again automatically: the caller learns that it may have run and decides. */
export type CallOutcome =
  | {
      kind: "done";
      ok: boolean;
      status: number;
      /** The upstream's JSON, parsed; its text when it was not JSON. */
      body: unknown;
      charge: string;
      via: "free" | "grant" | "ticket";
      estimateUsd: number;
      chargedUsd: number | null;
    }
  | { kind: "held"; ticket: string; operation: string; priceUsd: number; approveUrl: string; grant: GrantView | null; message: string }
  | { kind: "denied"; ticket: string; operation: string; message: string }
  | { kind: "uncertain"; charge: string; operation: string; estimateUsd: number; message: string }
  | {
      kind: "refused";
      error: "unknown_operation" | "invalid_params" | "not_configured" | "upstream_unreachable" | "ticket_mismatch";
      message: string;
      problems: readonly string[];
    };

/** A ticket's or a grant's state, for the machine that asked for it. */
export interface Decided {
  id: string;
  status: "pending" | "approved" | "denied" | "used" | "expired" | "active" | "ended";
}

export interface GrantAsk {
  run: string;
  label: string;
  capUsd: number;
  basis: string;
}

export interface GrantAnswer {
  grant: string;
  runToken: string;
  status: "pending";
  approveUrl: string;
}

export interface UsageRange {
  /** Epoch milliseconds, inclusive. */
  since: number;
  /** Epoch milliseconds, exclusive. */
  until: number;
  /** One session only, or every session. */
  session: string | null;
}

/** Usage over a range, read from the two places it lives: model usage from Claude Code's own OTel `api_request` events
 * in D1 (API-equivalent dollars, a client-side estimate under a subscription), and third-party calls from the
 * `gateway.call` rows and the ledger's charges. */
export interface UsageSummary {
  model: { apiEquivalentUsd: number; inputTokens: number; outputTokens: number; requests: number; sessions: number };
  thirdParty: { calls: number; failed: number; spentUsd: number; byOperation: readonly { operation: string; calls: number; usd: number }[] };
  grants: readonly GrantView[];
}

/** What the gateway tells the owner's chat, besides its ntfy push: an approval to give, and a decision made. Every
 * approval request comes from the ledger, whichever path asked (a skill script over HTTP, the tools over RPC), so
 * this is the one place the chat learns of them. `session` routes the card to the conversation that asked. */
export type Notice =
  | { kind: "ticket"; ticket: string; machine: string; session: string | null; operation: string; priceUsd: number; detail: string; approveUrl: string }
  | { kind: "grant"; grant: string; machine: string; session: string | null; label: string; capUsd: number; approveUrl: string }
  | { kind: "decided"; id: string; status: "approved" | "denied" | "active" | "ended"; session: string | null };

/** Implemented by the bot's `BotRpc`. The gateway binds it optionally: without the binding, ntfy alone carries
 * approvals, exactly as before. A notice that fails to deliver never fails the gateway's own work. */
export interface NoticeSink {
  notice(notice: Notice): Promise<void>;
}

export interface GatewayContract {
  /** One installation token for one repository, decided exactly as `POST /v1/github/installation-token` decides it:
   * the same request check, the same two permission sets, the same gate check on every write. */
  installationToken(repo: string, access: Access, caller: RpcCaller): Promise<Minted | Refusal>;
  /** The name of the machine this token was issued to, or null when the gateway issued no such token or revoked it. */
  machineToken(token: string): Promise<string | null>;
  /** The menu, as `GET /v1/operations` shows it, with each parameter described. */
  operations(): Promise<MenuEntry[]>;
  /** One menu operation, decided and run exactly as `POST /v1/<provider>/<operation>` runs it (same validation, price,
   * ledger decision, upstream call, charge, `gateway.call` row), recorded under `onBehalf.machine`.
   *
   * `redeem` names the ticket an earlier `held` outcome returned for this same request: the call then runs only by
   * using that ticket (approved, issued to `onBehalf.machine`, same request hash), never another approval and never a
   * grant, and answers `refused ticket_mismatch` otherwise. Tickets opened over RPC are bound: only an explicit
   * `redeem` uses them, so an identical request from another path cannot consume an approval a paused execution waits
   * on. */
  call(operation: string, task: Record<string, unknown>, onBehalf: OnBehalf, caller: RpcCaller, redeem: string | null): Promise<CallOutcome>;
  /** A ticket's or grant's state, or null when `machine` did not ask for it. */
  decision(id: string, machine: string): Promise<Decided | null>;
  /** A run grant asked for on a session's behalf, as `POST /v1/grants` asks; the owner allows it with a passkey. */
  requestGrant(ask: GrantAsk, onBehalf: OnBehalf, caller: RpcCaller): Promise<GrantAnswer>;
  /** Usage over a range, for the owner's `/usage` in chat. */
  usage(range: UsageRange): Promise<UsageSummary>;
}
