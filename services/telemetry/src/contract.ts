// What telemetry offers another Worker over a service binding, and the types both sides speak. This file imports
// nothing, so a bound Worker (the gateway, chat) imports its types without pulling telemetry's code into its build.
// `TelemetryRpc` in rpc.ts implements `TelemetryContract`, so a method changed on one side fails the other's typecheck.

/** One call the gateway made to a third party, recorded as a `gateway.call` row beside the OTel events, so a session's
 * agent work and its paid calls join on the session id. */
export interface CallRecord {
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

export interface TelemetryContract {
  /** Store one `gateway.call` row. Never throws: a failure to record is logged and never fails the call. */
  recordCall(call: CallRecord): Promise<void>;
  /** Usage over a range, for the owner's `/usage` in chat. */
  usage(range: UsageRange): Promise<UsageSummary>;
  /** OTLP logs a machine sent to the gateway's own `/otlp/v1/logs`, which named it `machine` from its bot token:
   * answered exactly as telemetry's route answers them. The gateway forwards here until every machine sends here. */
  ingestLogs(request: Request, machine: string): Promise<Response>;
}
