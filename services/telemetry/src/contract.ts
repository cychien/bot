import type { AccountId, BotId, Identity } from "../../gateway/src/identity";

/** Whose rows a read may see. There is no read without one: `account` always, and `bot` when the reader is a bot
 * (its own rows and no one else's, A21). A scope is built from a verified token or session, never from a request's
 * own fields. */
export interface Scope {
  account: AccountId;
  bot: BotId | null;
  legacyMachine?: string;
}

/** One call the gateway made to a third party, recorded as a `gateway.call` row beside the OTel events, so a session's
 * agent work and its paid calls join on the session id. */
export interface CallRecord {
  account?: AccountId;
  bot?: string;
  machine: string;
  session: string | null;
  agent: string | null;
  operation: string;
  provider: string;
  subject?: string;
  via: string;
  estimateUsd: number;
  chargedUsd: number | null;
  /** null when the request was sent and its answer lost (`uncertain`): the provider may have run it. */
  ok: boolean | null;
  status: number | null;
  started: number;
  /** The Worker that relayed the call over RPC ("tools"), kept in attrs; absent for a machine's own HTTP call. */
  relayedBy?: string;
  modelTiming?: { source: "cached" | "shared" | "vault"; gatewayMs: number; upstreamHeadersMs: number; transport?: "websocket" | "http"; relayId?: string | null };
}

export interface UsageRange {
  /** Epoch milliseconds, inclusive. */
  since: number;
  /** Epoch milliseconds, exclusive. */
  until: number;
  /** One session only, or every session. */
  session: string | null;
}

/** Usage over a range, from the `events` table only. Model usage comes from Claude Code's native OTel
 * `claude_code.api_request` rows (API-equivalent dollars, a client-side estimate under a subscription); third-party
 * calls from `gateway.call` rows. What the ledger charged is the gateway's (`GatewayContract.spending`). */
export interface UsageSummary {
  model: { apiEquivalentUsd: number; inputTokens: number; outputTokens: number; requests: number; sessions: number };
  calls: { total: number; failed: number; uncertain: number; byOperation: readonly { operation: string; calls: number; costUsd: number }[] };
}

export interface EventQuery {
  since: number;
  until: number;
  /** Exact matches; null for any. */
  event: string | null;
  session: string | null;
  /** At most EVENTS_PAGE rows a page; `before` is the last row's cursor from the page before. */
  before: string | null;
}

export const EVENTS_PAGE = 200;

export interface EventRow {
  id: string;
  ts: number;
  bot: string;
  source: string | null;
  event: string;
  session: string | null;
  tool: string | null;
  skill: string | null;
  model: string | null;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number | null;
  success: boolean | null;
  attrs: Record<string, unknown>;
}

export interface EventPage {
  rows: EventRow[];
  next: string | null;
}

export interface LatencyRecord {
  account: AccountId;
  bot: string;
  machine: string;
  ts: number;
  event: "chat.turn" | "chat.browser";
  model: string | null;
  success: boolean;
  durationMs: number;
  attrs: Record<string, string | number | boolean | null>;
}

/** Messages a person sent that a bot began to answer, by the quarter hour that starts at `at`. Every time zone's days
 * begin on one. */
export interface MessageCount {
  at: number;
  messages: number;
}

export interface TelemetryContract {
  recordLatency(record: LatencyRecord): Promise<void>;
  recordCall(call: CallRecord): Promise<void>;
  usage(range: UsageRange, scope?: Scope): Promise<UsageSummary>;
  events(scope: Scope, query: EventQuery): Promise<EventPage>;
  messages(scope: Scope, range: { since: number; until: number }): Promise<MessageCount[]>;
  ingestLogs(request: Request, machine: string, who?: Identity): Promise<Response>;
}
