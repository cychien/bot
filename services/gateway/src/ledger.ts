import { BOT_ID, FOUNDER, accountId, type AccountId } from "./identity";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { dayIn, randomToken, sha256 } from "./util";
import { accountPlan } from "./directory";
import { AROUND_WORK_MS, CHECK_MS, type CheckPermit, HOUR_MS, type MeterState, type PermitAnswer, type WorkInterval, PERMIT_WINDOW_MS, closedHours, overageUsd, periodOf, planOf, reserve as fit } from "./meter";
import { ingestAwake, polarConfigured } from "./polar";

const AWAKE_RETRY_MS = 10 * 60_000;
/** Just past the hour after `at`, when the hour holding `at` has closed. */
const nextHour = (at: number) => (Math.floor(at / HOUR_MS) + 1) * HOUR_MS + 60_000;

const TICKET_TTL_MS = 24 * 3600_000;
const RESERVATION_TTL_MS = 15 * 60_000;
const CHALLENGE_TTL_MS = 5 * 60_000;
/** How long the owner's `/land-setup` lets that bot set the repository up: room to write and try CI before setup runs. */
export const SETUP_PERMIT_TTL_MS = 60 * 60_000;
export const CLIENT_SESSION_IDLE_MS = 30 * 24 * 3600_000;

export interface Begin {
  token: string;
  /** SHA-256 of the bot token the call came with; it must still be a live token named `token`. */
  credential: string;
  runToken: string | null;
  /** The agent session the call is for, stored on a ticket it opens so the chat card lands in that conversation. */
  session: string | null;
  /** The ticket this call redeems (RPC only); null for today's lookup by request hash. */
  redeem: string | null;
  /** Open any new ticket as bound: redeemable only by an explicit `redeem`, never by the hash lookup. */
  bound: boolean;
  /** The bound Worker verified this credential's bot token itself on this request, and it names a live bot: a bot token
   * is signed, not stored here. Any other credential must be a live token of this ledger. */
  vouched: boolean;
  operation: string;
  requestHash: string;
  usd: number;
  detail: string;
}

export type Decision =
  | { kind: "unauthorized" }
  | { kind: "execute"; charge: string; via: "grant" | "ticket" | "free"; ticket?: string; grant?: string }
  /** `ceiling` is the owner's daily limit on grant spending when it, and not the grant's own cap, held the call. `asked`:
   * the machine asked for the request, anew or again, so the owner is told; a redeem that finds it waiting is not. */
  | { kind: "approval"; ticket: string; asked: boolean; usd: number; grant: GrantStatus | null; ceiling: number | null }
  | { kind: "denied"; ticket: string; by: string | null }
  | { kind: "mismatch"; reason: string };

export type Ticket = {
  id: string;
  operation: string;
  token: string;
  usd: number;
  detail: string;
  status: string;
  created_at: number;
  expires_at: number;
  decided_by: string | null;
  /** The agent session the ticket was asked for, so its notices reach that conversation. */
  session: string | null;
};

export type Grant = {
  id: string;
  run: string;
  label: string;
  token: string;
  cap_usd: number;
  basis: string;
  commands: string[];
  status: string;
  created_at: number;
  approved_at: number | null;
  approved_by: string | null;
  ended_at: number | null;
  session: string | null;
};

export type GrantStatus = Grant & { spent_usd: number };

type GrantRow = Omit<Grant, "commands"> & { commands: string };

export type Passkey = { id: string; public_key: string; counter: number; transports: string; name: string; rp_id: string; created_at: number };

export type ClientSession = { id: string; device: string; created_at: number; last_used_at: number };

export type Challenge = { id: string; purpose: string; subject: string; data: string; challenge: string; created_at: number };

export type MachineKind = "owner" | "project" | "bot" | "unclassified";
export type TokenOwner = { name: string; bot: string | null; kind: MachineKind };

export function tokenNameProblem(name: string): string | null {
  return /^[A-Za-z0-9._-]{1,64}$/.test(name) ? null : "a token name is 1 to 64 letters, digits, dots, dashes, or underscores";
}

export const MAX_COMMANDS = 10;

/** Whether an active grant pays for `price` now: within its own cap, and within the owner's daily ceiling on all
 * grant-paid spend when one is set. Tickets are outside the ceiling: a passkey approval of one exact call is the owner
 * deciding that call. The ceiling exists for project Sprites, where a grant may run for days with nobody watching. */
/** Who allowed a grant that needed no review: spending only, held by the daily ceiling. */
export const AUTO_GRANT = "the daily budget";

export function grantCovers(capUsd: number, spentOnGrant: number, price: number, dailyCeiling: number | null, grantSpentToday: number): boolean {
  return spentOnGrant + price <= capUsd + 1e-9 && (dailyCeiling === null || grantSpentToday + price <= dailyCeiling + 1e-9);
}

export function ceilingProblem(usd: number | null): string | null {
  return usd === null || (Number.isFinite(usd) && usd >= 0) ? null : "the daily limit is an amount in dollars, 0 or more, or empty for none";
}

export function grantRequestProblem(capUsd: unknown, basis: unknown, commands: unknown): string | null {
  if (typeof capUsd !== "number" || !Number.isFinite(capUsd) || capUsd < 0) return "cap_usd must be the most the run asks to spend, in dollars, 0 or more";
  if (typeof basis !== "string" || basis.length > 500) return "basis must say which paid calls the cap counts, in 500 characters or fewer";
  if (capUsd > 0 && !basis.trim()) return "basis must say which paid calls the cap counts";
  if (!Array.isArray(commands) || commands.length > MAX_COMMANDS || commands.some((c) => typeof c !== "string" || !c.trim() || c.length > 500)) {
    return `commands must list at most ${MAX_COMMANDS} exact commands, each 1 to 500 characters`;
  }
  if (capUsd === 0 && !commands.length) return "a grant asks to spend (cap_usd above 0), to run commands, or both";
  return null;
}

export function ledgerName(account: AccountId): string {
  return account === FOUNDER ? "ledger" : `ledger:${accountId(account)}`;
}

export function ledger(env: Env, account = FOUNDER) {
  return env.LEDGER.getByName(ledgerName(account));
}

export class Ledger extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, revoked_at INTEGER);
      CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, token TEXT NOT NULL, operation TEXT NOT NULL,
        usd REAL NOT NULL, detail TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        decided_by TEXT, decided_at INTEGER);
      CREATE TABLE IF NOT EXISTS charges (id TEXT PRIMARY KEY, day TEXT NOT NULL, token TEXT NOT NULL, operation TEXT NOT NULL,
        estimate_usd REAL NOT NULL, actual_usd REAL, status TEXT NOT NULL, via TEXT NOT NULL, ticket TEXT, created_at INTEGER NOT NULL,
        settled_at INTEGER, detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, run TEXT NOT NULL, label TEXT NOT NULL, token TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE, cap_usd REAL NOT NULL, basis TEXT NOT NULL, commands TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, created_at INTEGER NOT NULL, approved_at INTEGER,
        approved_by TEXT, ended_at INTEGER);
      CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, public_key TEXT NOT NULL, counter INTEGER NOT NULL,
        transports TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS client_sessions (hash TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, device TEXT NOT NULL,
        created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, revoked_at INTEGER);
      CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, purpose TEXT NOT NULL, subject TEXT NOT NULL, data TEXT NOT NULL,
        challenge TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS setup_permits (machine TEXT NOT NULL, repo TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (machine, repo));
      CREATE TABLE IF NOT EXISTS awake (bot TEXT NOT NULL, generation INTEGER NOT NULL, from_ms INTEGER NOT NULL, to_ms INTEGER NOT NULL,
        PRIMARY KEY (bot, generation));
      CREATE TABLE IF NOT EXISTS work (bot TEXT NOT NULL, generation INTEGER NOT NULL, seq INTEGER NOT NULL, from_ms INTEGER NOT NULL, to_ms INTEGER,
        PRIMARY KEY (bot, generation, seq));
      CREATE INDEX IF NOT EXISTS work_end ON work (to_ms);
      CREATE TABLE IF NOT EXISTS permits (bot TEXT PRIMARY KEY, from_ms INTEGER NOT NULL, until_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS awake_sent (hour INTEGER PRIMARY KEY, minutes INTEGER NOT NULL, sent_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS charges_day ON charges (day);
      CREATE INDEX IF NOT EXISTS tickets_request ON tickets (request_hash, status);
      CREATE INDEX IF NOT EXISTS tickets_machine_request ON tickets (token, request_hash, status);
    `);
    if (!this.sql.exec<{ name: string }>("PRAGMA table_info(awake)").toArray().some((c) => c.name === "legacy")) {
      this.sql.exec("ALTER TABLE awake ADD COLUMN legacy INTEGER NOT NULL DEFAULT 1");
    }
    this.sql.exec("CREATE INDEX IF NOT EXISTS awake_legacy ON awake (to_ms) WHERE legacy = 1");
    this.sql.exec(`CREATE VIEW IF NOT EXISTS usage_intervals AS
      SELECT bot, from_ms, to_ms FROM awake WHERE legacy = 1
      UNION ALL SELECT bot, from_ms, to_ms FROM work WHERE to_ms IS NOT NULL`);
    if (!this.sql.exec<{ name: string }>("PRAGMA table_info(passkeys)").toArray().some((c) => c.name === "rp_id")) {
      // Every passkey before RP IDs were kept was registered on the gateway's own pages.
      this.sql.exec("ALTER TABLE passkeys ADD COLUMN rp_id TEXT NOT NULL DEFAULT ''");
      this.sql.exec("UPDATE passkeys SET rp_id = ?", env.GATEWAY_ORIGIN ? new URL(env.GATEWAY_ORIGIN).hostname : "");
    }
    const columns = this.sql.exec<{ name: string }>("PRAGMA table_info(charges)").toArray().map((c) => c.name);
    if (!columns.includes("grant_id")) this.sql.exec("ALTER TABLE charges ADD COLUMN grant_id TEXT");
    const grantColumns = this.sql.exec<{ name: string }>("PRAGMA table_info(grants)").toArray().map((c) => c.name);
    if (grantColumns.includes("estimate_usd")) this.sql.exec("ALTER TABLE grants DROP COLUMN estimate_usd; ALTER TABLE grants DROP COLUMN estimate_basis");
    if (!grantColumns.includes("basis")) {
      this.sql.exec("ALTER TABLE grants ADD COLUMN basis TEXT NOT NULL DEFAULT ''");
      this.sql.exec("UPDATE grants SET status = 'ended', ended_at = ? WHERE status = 'pending'", Date.now());
      this.sql.exec("UPDATE grants SET cap_usd = 0 WHERE cap_usd IS NULL");
    }
    if (!this.sql.exec<{ name: string }>("PRAGMA table_info(grants)").toArray().some((c) => c.name === "commands")) {
      this.sql.exec("ALTER TABLE grants ADD COLUMN commands TEXT NOT NULL DEFAULT '[]'");
    }
    // Additive only, so code from before this deploy keeps working against the same tables.
    const ticketColumns = this.sql.exec<{ name: string }>("PRAGMA table_info(tickets)").toArray().map((c) => c.name);
    if (!ticketColumns.includes("session")) this.sql.exec("ALTER TABLE tickets ADD COLUMN session TEXT");
    if (!ticketColumns.includes("bound")) this.sql.exec("ALTER TABLE tickets ADD COLUMN bound INTEGER NOT NULL DEFAULT 0");
    if (!this.sql.exec<{ name: string }>("PRAGMA table_info(grants)").toArray().some((c) => c.name === "session")) {
      this.sql.exec("ALTER TABLE grants ADD COLUMN session TEXT");
    }
    const tokenColumns = this.sql.exec<{ name: string }>("PRAGMA table_info(tokens)").toArray().map((column) => column.name);
    if (!tokenColumns.includes("bot")) this.sql.exec("ALTER TABLE tokens ADD COLUMN bot TEXT");
    if (!tokenColumns.includes("kind")) {
      this.sql.exec("ALTER TABLE tokens ADD COLUMN kind TEXT NOT NULL DEFAULT 'unclassified'");
      this.sql.exec("UPDATE tokens SET kind = 'bot' WHERE bot IS NOT NULL OR name GLOB 'bot-*'");
    }
  }

  private day(now: number): string {
    return dayIn(this.env.TIMEZONE || "UTC", now);
  }

  private expireStale(now: number): void {
    this.sql.exec("UPDATE charges SET status = 'unsettled', settled_at = ? WHERE status = 'reserved' AND created_at < ?", now, now - RESERVATION_TTL_MS);
    this.sql.exec("UPDATE tickets SET status = 'expired' WHERE status IN ('pending', 'approved') AND expires_at < ?", now);
    this.sql.exec("DELETE FROM challenges WHERE created_at < ?", now - CHALLENGE_TTL_MS);
  }

  private static readonly SPENT = `SUM(CASE WHEN status = 'charged' THEN COALESCE(actual_usd, estimate_usd)
                                            WHEN status IN ('reserved', 'unsettled') THEN estimate_usd ELSE 0 END)`;

  spent(now: number): number {
    this.expireStale(now);
    return this.sql.exec<{ total: number | null }>(`SELECT ${Ledger.SPENT} AS total FROM charges WHERE day = ?`, this.day(now)).toArray()[0]?.total ?? 0;
  }

  private grantSpent(grant: string): number {
    return this.sql.exec<{ total: number | null }>(`SELECT ${Ledger.SPENT} AS total FROM charges WHERE grant_id = ?`, grant).toArray()[0]?.total ?? 0;
  }

  private grantSpentOn(day: string): number {
    return this.sql.exec<{ total: number | null }>(`SELECT ${Ledger.SPENT} AS total FROM charges WHERE day = ? AND via = 'grant'`, day).toArray()[0]?.total ?? 0;
  }

  async tokenName(token: string): Promise<string | null> {
    return this.machineOf(await sha256(token));
  }

  /** A live token's machine, and the Desk's bot it was issued for when one was named. */
  async tokenOwner(token: string): Promise<TokenOwner | null> {
    return this.credentialOwner(await sha256(token));
  }

  credentialOwner(hash: string): TokenOwner | null {
    return this.sql.exec<TokenOwner>("SELECT name, bot, kind FROM tokens WHERE hash = ? AND revoked_at IS NULL", hash).toArray()[0] ?? null;
  }

  private machineOf(credential: string): string | null {
    return this.sql.exec<{ name: string }>("SELECT name FROM tokens WHERE hash = ? AND revoked_at IS NULL", credential).toArray()[0]?.name ?? null;
  }

  private holds(credential: string, machine: string): boolean {
    return this.machineOf(credential) === machine;
  }

  /** The one decision for one call. A call whose credential is no longer a live token of its machine is refused. A
   * call that names a ticket (`redeem`) runs only by that ticket. Otherwise a free call
   * runs; an unbound caller (HTTP) uses its machine's approved unbound ticket for the same request; an active grant pays
   * within its cap and the daily ceiling; a request the owner denied the machine stays denied; else the owner is asked,
   * on the machine's open unbound ticket for the same request or a new one, bound when the caller is. Tickets never
   * cross machines: each machine's card goes to its own bot's chat. */
  async begin(request: Begin): Promise<Decision> {
    const now = Date.now();
    this.expireStale(now);
    if (!request.vouched && !this.holds(request.credential, request.token)) return { kind: "unauthorized" };
    if (request.redeem !== null) return this.redeem(request, now);
    if (request.usd <= 0) return { kind: "execute", charge: this.reserve(request, now, "free"), via: "free" };
    const approved = request.bound
      ? undefined
      : this.sql
          .exec<{ id: string }>(
            "SELECT id FROM tickets WHERE request_hash = ? AND token = ? AND status = 'approved' AND bound = 0 ORDER BY created_at LIMIT 1",
            request.requestHash,
            request.token,
          )
          .toArray()[0];
    if (approved) {
      this.sql.exec("UPDATE tickets SET status = 'used' WHERE id = ?", approved.id);
      return { kind: "execute", charge: this.reserve(request, now, "ticket", approved.id), via: "ticket", ticket: approved.id };
    }
    const grant = request.runToken ? await this.grantByToken(request.runToken) : null;
    const ceiling = this.dailyGrantCeiling();
    let ceilingHeld = false;
    if (grant && grant.status === "active") {
      const spentToday = this.grantSpentOn(this.day(now));
      if (grantCovers(grant.cap_usd, grant.spent_usd, request.usd, ceiling, spentToday)) {
        return { kind: "execute", charge: this.reserve(request, now, "grant", null, grant.id), via: "grant", grant: grant.id };
      }
      ceilingHeld = grantCovers(grant.cap_usd, grant.spent_usd, request.usd, null, spentToday);
    }
    const open = this.sql
      .exec<{ id: string; status: string; decided_by: string | null }>(
        "SELECT id, status, decided_by FROM tickets WHERE request_hash = ? AND token = ? AND expires_at >= ? " +
          "AND (status = 'denied' OR (status = 'pending' AND bound = 0 AND ? = 0)) ORDER BY created_at DESC LIMIT 1",
        request.requestHash,
        request.token,
        now,
        request.bound ? 1 : 0,
      )
      .toArray()[0];
    if (open?.status === "denied") return { kind: "denied", ticket: open.id, by: open.decided_by };
    const held = { usd: request.usd, grant, ceiling: ceilingHeld ? ceiling : null };
    if (open) return { kind: "approval", ticket: open.id, asked: true, ...held };
    const id = randomToken("t_", 9);
    this.sql.exec(
      "INSERT INTO tickets (id, request_hash, token, operation, usd, detail, status, created_at, expires_at, session, bound) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)",
      id,
      request.requestHash,
      request.token,
      request.operation,
      request.usd,
      request.detail,
      now,
      now + TICKET_TTL_MS,
      request.session,
      request.bound ? 1 : 0,
    );
    return { kind: "approval", ticket: id, asked: true, ...held };
  }

  /** Exactly the named ticket: issued to this machine for this request, and approved. Never a grant, never another. */
  private redeem(request: Begin, now: number): Decision {
    const found = this.sql
      .exec<{ id: string; token: string; request_hash: string; status: string; decided_by: string | null }>(
        "SELECT id, token, request_hash, status, decided_by FROM tickets WHERE id = ?",
        request.redeem,
      )
      .toArray()[0];
    if (!found || found.token !== request.token) return { kind: "mismatch", reason: `this machine was issued no ticket ${request.redeem}` };
    if (found.request_hash !== request.requestHash) return { kind: "mismatch", reason: `ticket ${found.id} was issued for another request` };
    if (found.status === "approved") {
      this.sql.exec("UPDATE tickets SET status = 'used' WHERE id = ?", found.id);
      return { kind: "execute", charge: this.reserve(request, now, "ticket", found.id), via: "ticket", ticket: found.id };
    }
    if (found.status === "denied") return { kind: "denied", ticket: found.id, by: found.decided_by };
    if (found.status === "pending") return { kind: "approval", ticket: found.id, asked: false, usd: request.usd, grant: null, ceiling: null };
    return { kind: "mismatch", reason: `ticket ${found.id} is ${found.status}` };
  }

  private reserve(request: Begin, now: number, via: string, ticket: string | null = null, grant: string | null = null): string {
    const id = randomToken("c_", 9);
    this.sql.exec(
      "INSERT INTO charges (id, day, token, operation, estimate_usd, status, via, ticket, grant_id, created_at, detail) VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?, ?)",
      id,
      this.day(now),
      request.token,
      request.operation,
      request.usd,
      via,
      ticket,
      grant,
      now,
      request.detail,
    );
    return id;
  }

  /** The request was sent and its answer lost: the provider may have run it, so it counts at its estimate. */
  settleUncertain(charge: string): void {
    this.sql.exec("UPDATE charges SET status = 'charged', actual_usd = estimate_usd, settled_at = ? WHERE id = ? AND status = 'reserved'", Date.now(), charge);
  }

  settle(charge: string, actualUsd: number | null, ok: boolean): void {
    this.sql.exec(
      "UPDATE charges SET status = ?, actual_usd = ?, settled_at = ? WHERE id = ? AND status = 'reserved'",
      ok || (actualUsd ?? 0) > 0 ? "charged" : "failed",
      actualUsd,
      Date.now(),
      charge,
    );
  }

  ticket(id: string): Ticket | null {
    this.expireStale(Date.now());
    return this.sql.exec<Ticket>("SELECT id, operation, token, usd, detail, status, created_at, expires_at, decided_by, session FROM tickets WHERE id = ?", id).toArray()[0] ?? null;
  }

  decide(id: string, approve: boolean, by: string): Ticket {
    const found = this.ticket(id);
    if (!found) throw new Error(`no ticket ${id}`);
    if (found.status !== "pending") throw new Error(`ticket ${id} is ${found.status}, not pending`);
    this.sql.exec("UPDATE tickets SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?", approve ? "approved" : "denied", by, Date.now(), id);
    return this.ticket(id)!;
  }

  /** The owner's daily limit on /admin, else the deploy's RUN_DAILY_BUDGET_USD, else none. */
  dailyGrantCeiling(): number | null {
    const row = this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'daily_grant_ceiling_usd'").toArray()[0];
    if (row) return Number(row.value);
    const budget = this.env.RUN_DAILY_BUDGET_USD?.trim() ? Number(this.env.RUN_DAILY_BUDGET_USD) : NaN;
    return Number.isFinite(budget) && budget >= 0 ? budget : null;
  }

  /** Set on /admin by the owner (Access), never over a machine token. null removes the ceiling. */
  setDailyGrantCeiling(usd: number | null): void {
    const problem = ceilingProblem(usd);
    if (problem) throw new Error(problem);
    if (usd === null) this.sql.exec("DELETE FROM settings WHERE key = 'daily_grant_ceiling_usd'");
    else this.sql.exec("INSERT INTO settings (key, value) VALUES ('daily_grant_ceiling_usd', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(usd));
  }

  /** Spend reserved between two instants, by how it was paid, priced as `SPENT` prices it. */
  spentBetween(since: number, until: number): Record<"free" | "grant" | "ticket", number> {
    this.expireStale(Date.now());
    const spent = { free: 0, grant: 0, ticket: 0 };
    const rows = this.sql.exec<{ via: keyof typeof spent; total: number | null }>(
      `SELECT via, ${Ledger.SPENT} AS total FROM charges WHERE created_at >= ? AND created_at < ? GROUP BY via`,
      since,
      until,
    );
    for (const row of rows) spent[row.via] = row.total ?? 0;
    return spent;
  }

  openGrants(): GrantStatus[] {
    return this.sql
      .exec<GrantRow>(
        "SELECT id, run, label, token, cap_usd, basis, commands, status, created_at, approved_at, approved_by, ended_at, session FROM grants WHERE status IN ('pending', 'active') ORDER BY created_at",
      )
      .toArray()
      .map((g) => this.withSpent(g)!);
  }

  tickets(limit = 20): Ticket[] {
    this.expireStale(Date.now());
    return this.sql
      .exec<Ticket>("SELECT id, operation, token, usd, detail, status, created_at, expires_at, decided_by, session FROM tickets ORDER BY created_at DESC LIMIT ?", limit)
      .toArray();
  }

  /** Null when `credential` is no longer a live token of `token`. */
  async requestGrant(
    token: string,
    run: string,
    label: string,
    capUsd: number,
    basis: string,
    commands: string[],
    session: string | null,
    credential: string,
  ): Promise<{ grant: Grant; runToken: string } | null> {
    if (!this.holds(credential, token)) return null;
    const runToken = randomToken("sr_", 32);
    const id = randomToken("g_", 9);
    const now = Date.now();
    // Spending alone runs unreviewed within the daily ceiling; a command only the owner may allow always waits for them.
    const auto = commands.length === 0 && this.dailyGrantCeiling() !== null;
    this.sql.exec(
      "INSERT INTO grants (id, run, label, token, token_hash, cap_usd, basis, commands, status, created_at, approved_at, approved_by, session) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      run.slice(0, 120),
      label.slice(0, 300),
      token,
      await sha256(runToken),
      capUsd,
      basis.slice(0, 500),
      JSON.stringify(commands),
      auto ? "active" : "pending",
      now,
      auto ? now : null,
      auto ? AUTO_GRANT : null,
      session,
    );
    return { grant: this.grant(id)!, runToken };
  }

  private withSpent(row: GrantRow | undefined): GrantStatus | null {
    return row ? { ...row, commands: JSON.parse(row.commands) as string[], spent_usd: this.grantSpent(row.id) } : null;
  }

  grant(id: string): GrantStatus | null {
    return this.withSpent(
      this.sql
        .exec<GrantRow>("SELECT id, run, label, token, cap_usd, basis, commands, status, created_at, approved_at, approved_by, ended_at, session FROM grants WHERE id = ?", id)
        .toArray()[0],
    );
  }

  async grantByToken(runToken: string): Promise<GrantStatus | null> {
    const row = this.sql.exec<{ id: string }>("SELECT id FROM grants WHERE token_hash = ?", await sha256(runToken)).toArray()[0];
    return row ? this.grant(row.id) : null;
  }

  approveGrant(id: string, by: string): GrantStatus {
    const found = this.grant(id);
    if (!found) throw new Error(`no grant ${id}`);
    if (found.status !== "pending") throw new Error(`grant ${id} is ${found.status}, not pending`);
    this.sql.exec("UPDATE grants SET status = 'active', approved_at = ?, approved_by = ? WHERE id = ?", Date.now(), by, id);
    return this.grant(id)!;
  }

  endGrant(id: string): GrantStatus | null {
    this.sql.exec("UPDATE grants SET status = 'ended', ended_at = ? WHERE id = ? AND status != 'ended'", Date.now(), id);
    return this.grant(id);
  }

  grants(limit = 20): GrantStatus[] {
    return this.sql
      .exec<GrantRow>(
        "SELECT id, run, label, token, cap_usd, basis, commands, status, created_at, approved_at, approved_by, ended_at, session FROM grants ORDER BY created_at DESC LIMIT ?",
        limit,
      )
      .toArray()
      .map((g) => this.withSpent(g)!);
  }

  /** The RP IDs that hold a passkey, so the admin page can say why none here can authorize another. */
  passkeyRPIDs(): string[] {
    return this.sql.exec<{ rp_id: string }>("SELECT DISTINCT rp_id FROM passkeys ORDER BY rp_id").toArray().map((r) => r.rp_id);
  }

  passkeys(rpID: string): Passkey[] {
    return this.sql
      .exec<Passkey>("SELECT id, public_key, counter, transports, name, rp_id, created_at FROM passkeys WHERE rp_id = ? ORDER BY created_at", rpID)
      .toArray();
  }

  addPasskey(key: Omit<Passkey, "created_at">): void {
    this.sql.exec(
      "INSERT INTO passkeys (id, public_key, counter, transports, name, rp_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      key.id,
      key.public_key,
      key.counter,
      key.transports,
      key.name,
      key.rp_id,
      Date.now(),
    );
    this.sql.exec("INSERT INTO settings (key, value) VALUES ('passkey_bootstrapped', '1') ON CONFLICT (key) DO NOTHING");
  }

  /** Forget every passkey once per `mark`, so the next one registers with only the owner's sign-in. Only a deploy sets
   * the mark, which makes this the owner's way back from lost passkeys or a gateway hostname that changed. */
  resetPasskeys(mark: string): boolean {
    if (this.sql.exec("SELECT 1 FROM settings WHERE key = 'passkey_reset' AND value = ?", mark).toArray().length) return false;
    this.sql.exec("DELETE FROM passkeys");
    this.sql.exec("DELETE FROM settings WHERE key = 'passkey_bootstrapped'");
    this.sql.exec("INSERT INTO settings (key, value) VALUES ('passkey_reset', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", mark);
    return true;
  }

  bootstrapped(): boolean {
    return this.sql.exec("SELECT 1 FROM settings WHERE key = 'passkey_bootstrapped'").toArray().length > 0;
  }

  setPasskeyCounter(id: string, counter: number): void {
    this.sql.exec("UPDATE passkeys SET counter = ? WHERE id = ?", counter, id);
  }

  createChallenge(purpose: string, subject: string, challenge: string, data: unknown = {}): string {
    const id = randomToken("ch_", 12);
    this.sql.exec(
      "INSERT INTO challenges (id, purpose, subject, data, challenge, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      purpose,
      subject,
      JSON.stringify(data),
      challenge,
      Date.now(),
    );
    return id;
  }

  takeChallenge(id: string, purpose: string, subject: string): Challenge | null {
    this.expireStale(Date.now());
    const found = this.sql
      .exec<Challenge>("SELECT id, purpose, subject, data, challenge, created_at FROM challenges WHERE id = ? AND purpose = ? AND subject = ?", id, purpose, subject)
      .toArray()[0];
    this.sql.exec("DELETE FROM challenges WHERE id = ?", id);
    return found ?? null;
  }

  /** The owner typed `/land-setup <repo>` to the bot on `machine`: it may set that repository up for SETUP_PERMIT_TTL_MS. */
  permitSetup(machine: string, repo: string, now: number): void {
    this.sql.exec("DELETE FROM setup_permits WHERE created_at < ?", now - SETUP_PERMIT_TTL_MS);
    this.sql.exec("INSERT OR REPLACE INTO setup_permits (machine, repo, created_at) VALUES (?, ?, ?)", machine, repo.toLowerCase(), now);
  }

  setupPermitted(machine: string, repo: string, now: number): boolean {
    return this.sql
      .exec("SELECT 1 FROM setup_permits WHERE machine = ? AND repo = ? AND created_at >= ?", machine, repo.toLowerCase(), now - SETUP_PERMIT_TTL_MS)
      .toArray().length > 0;
  }

  /** A one-use code, good for CHALLENGE_TTL_MS, that lets the client register its first passkey on its own RP ID. */
  createEnrollCode(): string {
    const alphabet = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
    const code = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => alphabet[b % alphabet.length]).join("");
    this.sql.exec("INSERT INTO challenges (id, purpose, subject, data, challenge, created_at) VALUES (?, 'enroll-code', 'owner', '{}', '', ?)", code, Date.now());
    return code;
  }

  takeEnrollCode(code: string): boolean {
    return this.takeChallenge(code.trim().toUpperCase(), "enroll-code", "owner") !== null;
  }

  /** A signed-in client device. Only the token's hash is kept; the token itself lives in the device's cookie. */
  async createClientSession(device: string, prefix = "cs_"): Promise<string> {
    const token = randomToken(prefix, 32);
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO client_sessions (hash, id, device, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)",
      await sha256(token),
      randomToken("s_", 8),
      device.slice(0, 64) || "device",
      now,
      now,
    );
    return token;
  }

  /** The live session this token holds, or null. Unused for CLIENT_SESSION_IDLE_MS, a session ends. */
  async clientSession(token: string): Promise<ClientSession | null> {
    const now = Date.now();
    const found = this.sql
      .exec<ClientSession>("SELECT id, device, created_at, last_used_at FROM client_sessions WHERE hash = ? AND revoked_at IS NULL", await sha256(token))
      .toArray()[0];
    if (!found || now - found.last_used_at > CLIENT_SESSION_IDLE_MS) return null;
    if (now - found.last_used_at > 60_000) this.sql.exec("UPDATE client_sessions SET last_used_at = ? WHERE id = ?", now, found.id);
    return found;
  }

  async endClientSession(token: string): Promise<void> {
    this.sql.exec("UPDATE client_sessions SET revoked_at = ? WHERE hash = ? AND revoked_at IS NULL", Date.now(), await sha256(token));
  }

  clientSessions(): ClientSession[] {
    return this.sql
      .exec<ClientSession>("SELECT id, device, created_at, last_used_at FROM client_sessions WHERE revoked_at IS NULL AND last_used_at > ? ORDER BY last_used_at DESC", Date.now() - CLIENT_SESSION_IDLE_MS)
      .toArray();
  }

  revokeClientSession(id: string): void {
    this.sql.exec("UPDATE client_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", Date.now(), id);
  }

  /** Physical uptime is separate from usage: only rows predating work intervals count toward the plan, and for an
   * `unattended` stretch the seconds around its work (`AROUND_WORK_MS`), without those it only `waited`. */
  async observed(bot: string, generation: number, fromMs: number, toMs: number, unattended = false, waitedMs = 0): Promise<void> {
    this.sql.exec(
      "INSERT INTO awake (bot, generation, from_ms, to_ms, legacy) VALUES (?, ?, ?, ?, 0) ON CONFLICT (bot, generation) DO NOTHING",
      bot, generation, fromMs, toMs,
    );
    if (unattended) {
      const { ms } = this.sql.exec<{ ms: number }>("SELECT COALESCE(SUM(to_ms - from_ms), 0) AS ms FROM work WHERE bot = ? AND generation = ? AND to_ms IS NOT NULL", bot, generation).one();
      const around = Math.min(AROUND_WORK_MS, toMs - fromMs - ms - waitedMs);
      if (ms > 0 && around > 0) await this.recordWork({ bot, generation, seq: 0, fromMs: toMs - around, toMs });
    }
    this.sql.exec("DELETE FROM permits WHERE bot = ? AND from_ms <= ?", bot, toMs);
  }

  async recordWork({ bot, generation, seq, fromMs, toMs }: WorkInterval): Promise<void> {
    this.sql.exec(
      `INSERT INTO work (bot, generation, seq, from_ms, to_ms) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (bot, generation, seq) DO UPDATE SET to_ms = excluded.to_ms WHERE work.to_ms IS NULL`,
      bot, generation, seq, fromMs, toMs,
    );
    if (toMs !== null && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(nextHour(toMs));
  }

  /** Sends Polar completed active minutes for Plus accounts. */
  async alarm(): Promise<void> {
    const account = this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'account'").toArray()[0]?.value;
    if (!account) return;
    try {
      await this.sendAwake(accountId(account), Date.now());
    } catch (error) {
      console.log(JSON.stringify({ event: "ledger.awake_send_failed", message: String(error) }));
      await this.ctx.storage.setAlarm(Date.now() + AWAKE_RETRY_MS);
    }
  }

  /** The closed hours of the current period not yet sent, each carrying what was recorded since the last one, so a
   * stretch recorded after its hour went out is billed in the next hour sent and never twice. */
  async sendAwake(account: AccountId, now: number): Promise<{ hour: number; minutes: number }[]> {
    const plan = await accountPlan(this.env, account);
    if (plan?.plan !== "plus" || !polarConfigured(this.env)) return [];
    const { start, end } = periodOf(plan.plan, plan.period, now);
    const stretches = this.sql
      .exec<{ from: number; to: number }>('SELECT MAX(from_ms, ?1) AS "from", MIN(to_ms, ?2) AS "to" FROM usage_intervals WHERE to_ms > ?1 AND from_ms < ?2', start, end)
      .toArray();
    const sent = this.sql
      .exec<{ hour: number | null; minutes: number | null }>("SELECT MAX(hour) AS hour, SUM(minutes) AS minutes FROM awake_sent WHERE hour >= ?", Math.floor(start / HOUR_MS))
      .one();
    const hours = closedHours(stretches, sent.hour, sent.minutes ?? 0, now);
    await ingestAwake(this.env, hours.map((h) => ({ account, ...h })));
    for (const h of hours) this.sql.exec("INSERT OR REPLACE INTO awake_sent (hour, minutes, sent_at) VALUES (?, ?, ?)", h.hour, h.minutes, now);
    return hours;
  }

  async meterState(account: AccountId, now: number): Promise<MeterState> {
    const row = await accountPlan(this.env, account);
    const limits = planOf(row?.plan ?? "free");
    const { start, end } = periodOf(limits.plan, row?.period ?? null, now);
    const remaining = this.sql.exec<{ ms: number }>(
      "SELECT COALESCE(SUM(MAX(0, MIN(until_ms, ?2) - MAX(from_ms, ?1))), 0) AS ms FROM permits", now, end,
    ).one().ms;
    const rows = this.sql.exec<{ bot: string; closed: number; live: number }>(
      `SELECT bot, SUM(closed) AS closed, SUM(live) AS live FROM (
         SELECT bot, MIN(to_ms, ?2) - MAX(from_ms, ?1) AS closed, 0 AS live FROM usage_intervals WHERE to_ms > ?1 AND from_ms < ?2
         UNION ALL
         SELECT w.bot, 0, MAX(0, MIN(?3, COALESCE(p.until_ms, ?3)) - MAX(w.from_ms, ?1))
         FROM work w LEFT JOIN permits p ON w.bot = p.bot WHERE w.to_ms IS NULL
       ) GROUP BY bot`, start, end, now,
    ).toArray();
    const usedSeconds = rows.reduce((sum, r) => sum + Math.round(r.closed / 1000), 0);
    const byBot = rows.map((r) => ({ bot: r.bot, seconds: Math.round((r.closed + r.live) / 1000) }));
    const runningSeconds = byBot.reduce((sum, b) => sum + b.seconds, 0) - usedSeconds;
    return {
      plan: limits.plan, periodStart: start, periodEnd: end, usedSeconds, heldSeconds: runningSeconds + Math.ceil(remaining / 1000),
      runningSeconds, includedSeconds: limits.includedSeconds,
      overageUsd: overageUsd(limits, usedSeconds), capUsd: row?.capUsd ?? null,
      byBot: byBot.sort((a, b) => b.seconds - a.seconds || a.bot.localeCompare(b.bot)),
    };
  }

  /** A window of awake time for a bot the pool is about to wake, or to keep awake past its permit; the one object
   * serializes them, so the account's bots cannot together take more than is left. */
  async permit(account: AccountId, bot: string, now: number): Promise<PermitAnswer> {
    this.sql.exec("INSERT OR IGNORE INTO settings (key, value) VALUES ('account', ?)", account);
    const state = await this.meterState(account, now);
    const granted = fit(state, planOf(state.plan), PERMIT_WINDOW_MS / 1000);
    if (!granted.ok) return granted;
    const current = this.sql.exec<{ until_ms: number }>("SELECT until_ms FROM permits WHERE bot = ?", bot).toArray()[0];
    const until = Math.max(now, current?.until_ms ?? now) + granted.seconds * 1000;
    this.sql.exec("INSERT INTO permits (bot, from_ms, until_ms) VALUES (?, ?, ?) ON CONFLICT (bot) DO UPDATE SET until_ms = excluded.until_ms", bot, now, until);
    return { ok: true, until };
  }

  /** Counts a check that runs without the bot's computer, or says why no time is left for it, just as a wake would. One
   * that runs while the bot works is part of that work. */
  async check(account: AccountId, bot: string, now: number): Promise<CheckPermit> {
    this.sql.exec("INSERT OR IGNORE INTO settings (key, value) VALUES ('account', ?)", account);
    if (this.sql.exec("SELECT 1 FROM permits WHERE bot = ? AND until_ms > ?", bot, now).toArray().length === 0) {
      const state = await this.meterState(account, now);
      const granted = fit(state, planOf(state.plan), CHECK_MS / 1000);
      if (!granted.ok) return granted;
    }
    if (this.sql.exec("SELECT 1 FROM work WHERE bot = ? AND to_ms IS NULL LIMIT 1", bot).toArray().length) return { ok: true };
    const hour = Math.floor(now / HOUR_MS);
    this.sql.exec(
      `INSERT INTO work (bot, generation, seq, from_ms, to_ms) VALUES (?1, 0, ?2, ?3, ?3 + ?4)
       ON CONFLICT (bot, generation, seq) DO UPDATE SET to_ms = to_ms + ?4`,
      bot, hour, hour * HOUR_MS, CHECK_MS,
    );
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(nextHour(now));
    return { ok: true };
  }

  /** Awake seconds per bot within [fromMs, toMs), each stretch clipped to it. */
  async awakeSeconds(fromMs: number, toMs: number): Promise<{ bot: string; seconds: number }[]> {
    return this.sql
      .exec<{ bot: string; ms: number }>(
        "SELECT bot, SUM(MIN(to_ms, ?2) - MAX(from_ms, ?1)) AS ms FROM awake WHERE to_ms > ?1 AND from_ms < ?2 GROUP BY bot ORDER BY bot",
        fromMs, toMs,
      )
      .toArray()
      .map((r) => ({ bot: r.bot, seconds: Math.round(r.ms / 1000) }));
  }

  async createToken(name: string, bot: string | null = null): Promise<string> {
    const problem = tokenNameProblem(name);
    if (problem) throw new Error(problem);
    if (this.sql.exec("SELECT 1 FROM tokens WHERE name = ?", name).toArray().length) throw new Error(`a token named ${name} exists; revoke it first`);
    if (bot !== null && !BOT_ID.test(bot)) throw new Error("Invalid bot");
    const kind: MachineKind = bot !== null || name.startsWith("bot-") ? "bot"
      : name.startsWith("project-") ? "project"
      : name.startsWith("spare-") ? "unclassified" : "owner";
    const token = randomToken("sg_", 32);
    this.sql.exec("INSERT INTO tokens (hash, name, created_at, bot, kind) VALUES (?, ?, ?, ?, ?)", await sha256(token), name, Date.now(), bot, kind);
    return token;
  }

  /** Revoking a machine's token also ends what it was allowed: its open grants end and its open tickets expire, so a
   * token later issued under the same name starts with no approval. Answers the grants it ended. */
  revokeToken(name: string): GrantStatus[] {
    this.sql.exec("DELETE FROM tokens WHERE name = ?", name);
    this.sql.exec("DELETE FROM setup_permits WHERE machine = ?", name);
    this.sql.exec("UPDATE tickets SET status = 'expired' WHERE token = ? AND status IN ('pending', 'approved')", name);
    const open = this.sql.exec<{ id: string }>("SELECT id FROM grants WHERE token = ? AND status IN ('pending', 'active')", name).toArray();
    return open.map((g) => this.endGrant(g.id)!);
  }

  machineOwner(name: string): { bot: string | null } | null {
    return this.sql.exec<{ bot: string | null }>("SELECT bot FROM tokens WHERE name = ? AND revoked_at IS NULL", name).toArray()[0] ?? null;
  }

  tokens(): { name: string; created_at: number }[] {
    return this.sql.exec<{ name: string; created_at: number }>("SELECT name, created_at FROM tokens WHERE revoked_at IS NULL ORDER BY created_at").toArray();
  }

  audit(limit = 50) {
    this.expireStale(Date.now());
    return this.sql
      .exec(
        "SELECT id, day, token, operation, estimate_usd, actual_usd, status, via, ticket, grant_id, created_at, detail FROM charges ORDER BY created_at DESC LIMIT ?",
        limit,
      )
      .toArray();
  }

  status() {
    const now = Date.now();
    return { day: this.day(now), spent_usd: this.spent(now) };
  }
}
