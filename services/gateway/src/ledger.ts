import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { dayIn, randomToken, sha256 } from "./util";

const TICKET_TTL_MS = 24 * 3600_000;
const RESERVATION_TTL_MS = 15 * 60_000;
const CHALLENGE_TTL_MS = 5 * 60_000;

export interface Begin {
  token: string;
  runToken: string | null;
  /** The agent session the call is for, stored on a ticket it opens so the chat card lands in that conversation. */
  session: string | null;
  /** The ticket this call redeems (RPC only); null for today's lookup by request hash. */
  redeem: string | null;
  /** Open any new ticket as bound: redeemable only by an explicit `redeem`, never by the hash lookup. */
  bound: boolean;
  operation: string;
  requestHash: string;
  usd: number;
  detail: string;
}

export type Decision =
  | { kind: "execute"; charge: string; via: "grant" | "ticket" | "free"; ticket?: string; grant?: string }
  | { kind: "approval"; ticket: string; created: boolean; usd: number; grant: GrantStatus | null }
  | { kind: "denied"; ticket: string; by: string | null };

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
};

export type GrantStatus = Grant & { spent_usd: number };

type GrantRow = Omit<Grant, "commands"> & { commands: string };

export type Passkey = { id: string; public_key: string; counter: number; transports: string; name: string; created_at: number };

export type Challenge = { id: string; purpose: string; subject: string; data: string; challenge: string; created_at: number };

export function tokenNameProblem(name: string): string | null {
  return /^[A-Za-z0-9._-]{1,64}$/.test(name) ? null : "a token name is 1 to 64 letters, digits, dots, dashes, or underscores";
}

export const MAX_COMMANDS = 10;

/** Whether an active grant pays for `price` now: within its own cap, and within the owner's daily ceiling on all
 * grant-paid spend when one is set. Tickets are outside the ceiling: a passkey approval of one exact call is the owner
 * deciding that call. The ceiling exists for project Sprites, where a grant may run for days with nobody watching. */
export function grantCovers(capUsd: number, spentOnGrant: number, price: number, dailyCeiling: number | null, grantSpentToday: number): boolean {
  // spentOnGrant + price <= capUsd + 1e-9 && (dailyCeiling === null || grantSpentToday + price <= dailyCeiling + 1e-9)
  throw new Error("not implemented");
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

/** The one Ledger the gateway keeps. */
export function ledger(env: Env) {
  return env.LEDGER.get(env.LEDGER.idFromName("ledger"));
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
      CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, purpose TEXT NOT NULL, subject TEXT NOT NULL, data TEXT NOT NULL,
        challenge TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS charges_day ON charges (day);
      CREATE INDEX IF NOT EXISTS tickets_request ON tickets (request_hash, status);
    `);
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
    // TODO additive, tolerated by old code still running after a deploy:
    //   tickets.session TEXT, grants.session TEXT (the conversation a notice routes to);
    //   tickets.bound INTEGER NOT NULL DEFAULT 0 (opened over RPC; skipped by the hash lookup below); settings row
    //   'daily_grant_ceiling_usd' (absent = no ceiling, today's behavior).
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

  async tokenName(token: string): Promise<string | null> {
    const row = this.sql.exec<{ name: string }>("SELECT name FROM tokens WHERE hash = ? AND revoked_at IS NULL", await sha256(token)).toArray()[0];
    return row ? row.name : null;
  }

  async begin(request: Begin): Promise<Decision> {
    const now = Date.now();
    this.expireStale(now);
    if (request.usd <= 0) return { kind: "execute", charge: this.reserve(request, now, "free"), via: "free" };
    // TODO redeem: when request.redeem is set, this is the only path:
    //   t = SELECT ... FROM tickets WHERE id = request.redeem
    //   t && t.token === request.token && t.request_hash === request.requestHash && t.status === 'approved'
    //     ? (UPDATE tickets SET status = 'used'; execute via "ticket")
    //     : t?.status === 'denied' ? denied : t?.status === 'pending' ? approval (created: false) : mismatch
    //   (Decision gains { kind: "mismatch" }, which runCall answers as refused ticket_mismatch.)
    // The hash lookup below adds `AND bound = 0`, and the fall-through INSERT stores bound = request.bound.
    const approved = this.sql
      .exec<{ id: string }>("SELECT id FROM tickets WHERE request_hash = ? AND status = 'approved' ORDER BY created_at LIMIT 1", request.requestHash)
      .toArray()[0];
    if (approved) {
      this.sql.exec("UPDATE tickets SET status = 'used' WHERE id = ?", approved.id);
      return { kind: "execute", charge: this.reserve(request, now, "ticket", approved.id), via: "ticket", ticket: approved.id };
    }
    const grant = request.runToken ? await this.grantByToken(request.runToken) : null;
    // TODO: grantCovers(grant.cap_usd, grant.spent_usd, request.usd, this.dailyGrantCeiling(), this.grantSpentOn(day)),
    // and store request.session on the ticket the fall-through opens.
    if (grant && grant.status === "active" && grant.spent_usd + request.usd <= grant.cap_usd + 1e-9) {
      return { kind: "execute", charge: this.reserve(request, now, "grant", null, grant.id), via: "grant", grant: grant.id };
    }
    const open = this.sql
      .exec<{ id: string; status: string; decided_by: string | null }>(
        "SELECT id, status, decided_by FROM tickets WHERE request_hash = ? AND status IN ('pending', 'denied') AND expires_at >= ? ORDER BY created_at DESC LIMIT 1",
        request.requestHash,
        now,
      )
      .toArray()[0];
    if (open?.status === "denied") return { kind: "denied", ticket: open.id, by: open.decided_by };
    if (open) return { kind: "approval", ticket: open.id, created: false, usd: request.usd, grant };
    const id = randomToken("t_", 9);
    this.sql.exec(
      "INSERT INTO tickets (id, request_hash, token, operation, usd, detail, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
      id,
      request.requestHash,
      request.token,
      request.operation,
      request.usd,
      request.detail,
      now,
      now + TICKET_TTL_MS,
    );
    return { kind: "approval", ticket: id, created: true, usd: request.usd, grant };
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
    return this.sql.exec<Ticket>("SELECT id, operation, token, usd, detail, status, created_at, expires_at, decided_by FROM tickets WHERE id = ?", id).toArray()[0] ?? null;
  }

  decide(id: string, approve: boolean, by: string): Ticket {
    const found = this.ticket(id);
    if (!found) throw new Error(`no ticket ${id}`);
    if (found.status !== "pending") throw new Error(`ticket ${id} is ${found.status}, not pending`);
    this.sql.exec("UPDATE tickets SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?", approve ? "approved" : "denied", by, Date.now(), id);
    return this.ticket(id)!;
  }

  /** The session a ticket or grant was asked for, for the `decided` notice. */
  sessionOf(id: string): string | null {
    // SELECT session FROM tickets|grants WHERE id = ?
    throw new Error("not implemented");
  }

  dailyGrantCeiling(): number | null {
    // SELECT value FROM settings WHERE key = 'daily_grant_ceiling_usd'
    throw new Error("not implemented");
  }

  /** Set on /admin by the owner (Access), never over a machine token. null removes the ceiling. */
  setDailyGrantCeiling(usd: number | null): void {
    throw new Error("not implemented");
  }

  /** Charged and reserved spend between two instants, priced as `SPENT` prices it. */
  spentBetween(since: number, until: number): number {
    throw new Error("not implemented");
  }

  openGrants(): GrantStatus[] {
    // grants with status pending or active, with spent_usd
    throw new Error("not implemented");
  }

  tickets(limit = 20): Ticket[] {
    this.expireStale(Date.now());
    return this.sql
      .exec<Ticket>("SELECT id, operation, token, usd, detail, status, created_at, expires_at, decided_by FROM tickets ORDER BY created_at DESC LIMIT ?", limit)
      .toArray();
  }

  async requestGrant(token: string, run: string, label: string, capUsd: number, basis: string, commands: string[]): Promise<{ grant: Grant; runToken: string }> {
    const runToken = randomToken("sr_", 32);
    const id = randomToken("g_", 9);
    this.sql.exec(
      "INSERT INTO grants (id, run, label, token, token_hash, cap_usd, basis, commands, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
      id,
      run.slice(0, 120),
      label.slice(0, 300),
      token,
      await sha256(runToken),
      capUsd,
      basis.slice(0, 500),
      JSON.stringify(commands),
      Date.now(),
    );
    return { grant: this.grant(id)!, runToken };
  }

  private withSpent(row: GrantRow | undefined): GrantStatus | null {
    return row ? { ...row, commands: JSON.parse(row.commands) as string[], spent_usd: this.grantSpent(row.id) } : null;
  }

  grant(id: string): GrantStatus | null {
    return this.withSpent(
      this.sql
        .exec<GrantRow>("SELECT id, run, label, token, cap_usd, basis, commands, status, created_at, approved_at, approved_by, ended_at FROM grants WHERE id = ?", id)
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
        "SELECT id, run, label, token, cap_usd, basis, commands, status, created_at, approved_at, approved_by, ended_at FROM grants ORDER BY created_at DESC LIMIT ?",
        limit,
      )
      .toArray()
      .map((g) => this.withSpent(g)!);
  }

  passkeys(): Passkey[] {
    return this.sql.exec<Passkey>("SELECT id, public_key, counter, transports, name, created_at FROM passkeys ORDER BY created_at").toArray();
  }

  addPasskey(key: Omit<Passkey, "created_at">): void {
    this.sql.exec(
      "INSERT INTO passkeys (id, public_key, counter, transports, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      key.id,
      key.public_key,
      key.counter,
      key.transports,
      key.name,
      Date.now(),
    );
    this.sql.exec("INSERT INTO settings (key, value) VALUES ('passkey_bootstrapped', '1') ON CONFLICT (key) DO NOTHING");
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

  async createToken(name: string): Promise<string> {
    const problem = tokenNameProblem(name);
    if (problem) throw new Error(problem);
    if (this.sql.exec("SELECT 1 FROM tokens WHERE name = ?", name).toArray().length) throw new Error(`a token named ${name} exists; revoke it first`);
    const token = randomToken("sg_", 32);
    this.sql.exec("INSERT INTO tokens (hash, name, created_at) VALUES (?, ?, ?)", await sha256(token), name, Date.now());
    return token;
  }

  revokeToken(name: string): boolean {
    return this.sql.exec("DELETE FROM tokens WHERE name = ?", name).rowsWritten > 0;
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
