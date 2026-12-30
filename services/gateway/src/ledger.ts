import { BOT_ID, FOUNDER, accountId, type AccountId, type BotId } from "./identity";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { dayIn, randomToken, sha256 } from "./util";
import { type AccountPlan, accountPlan } from "./directory";
import {
  ALONE_MS, type Alone, type BotCost, type BotUse, DAY_MS, EXTRA_HOUR_USD, EXTRA_STEP_MS, FORECAST_DAYS, HOUR_MS, LEAST_MS, MOST_USED, type MachineCosts, type Meter, type MeterState, PLANS,
  PROGRAM_DAY_MS, PROGRAM_RUN_MS, type Period, type PermitAnswer, type PlanTerms, type ProgramPermit, type Refusal, type Span, type Watched, type WorkInterval, extraMostUsd, extraMsOf, extraUsdOf, extraUsedMs, fastPace, fits,
  SPACE_GB_DAY_MS, SPACE_GRACE_MS, hourOf, leftMs, msOf, paidOf, periodAt, refusal, spaceMs, windowMs,
} from "./meter";
import { chargeExtra, offersTo } from "./polar";
import type { AccountData, HoursNotice } from "./machine";

const TICKET_TTL_MS = 24 * 3600_000;
const RESERVATION_TTL_MS = 15 * 60_000;
const CHALLENGE_TTL_MS = 5 * 60_000;
const TELL_AGAIN_MS = 60_000;
const CHARGE_AGAIN_MS = 10 * 60_000;
const CHARGED_AT_ONCE = 100;
const HOURLY_PROGRAM_GENERATION = 0;
/** How long the owner's `/land-setup` lets that bot set the repository up: room to write and try CI before setup runs. */
export const SETUP_PERMIT_TTL_MS = 60 * 60_000;
export const CLIENT_SESSION_IDLE_MS = 30 * 24 * 3600_000;

/** How long the pace of a bot looks back over the time whose cost is known, and at most how far. */
const PACE_MS = 10 * 60_000;
const PACE_BACK_MS = 7 * DAY_MS;

/** By the clock: how long a bot's machine was on for its account in stretches that ended, and in one that runs. */
type Clock = {
  bot: string;
  ended: number;
  running: number;
  /** What its programs in the cloud counted, which have no machine. */
  cloud: number;
  /** The part of it all from before the bot that has the name now. */
  earlier: number;
};
/** The part of that time whose cost is known, and the cost in US dollars. */
type Known = { bot: string; clockMs: number; cpu: number; memory: number; disk: number };
type BotUsage = { usedMs: number; runningMs: number; onMs: number; cloudMs: number; cpu: number; memory: number; disk: number };

/** Stands among the bots for what the account stores past its plan's space. No bot has this id. */
const SPACE = "";

type OpenPeriod = Pick<Period, keyof Period> & { extraMs: number };
const OPEN_PERIOD = 'p.plan, p.start_ms AS start, p.end_ms AS "end", p.included_ms AS includedMs, p.extra_ms AS extraMs';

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

function add(bots: Map<string | null, BotUsage>, bot: string | null, used: BotUsage, share: number): void {
  const sum = bots.get(bot);
  bots.set(bot, Object.fromEntries(Object.entries(used).map(([key, value]) => [key, (sum?.[key as keyof BotUsage] ?? 0) + value * share])) as BotUsage);
}

function total(bots: ReadonlyMap<string | null, BotUsage>, what: "usedMs" | "runningMs"): number {
  return [...bots.values()].reduce((sum, used) => sum + used[what], 0);
}

function botUse(bot: string | null, { usedMs, runningMs, onMs, cloudMs, cpu, memory, disk }: BotUsage): BotUse {
  const usd = cpu + memory + disk;
  return {
    bot, seconds: Math.round((usedMs + runningMs) / 1000), onSeconds: Math.round(onMs / 1000), cloudSeconds: Math.round(cloudMs / 1000),
    parts: usd > 0 ? { cpu: cpu / usd, memory: memory / usd, disk: disk / usd } : null,
  };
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
      CREATE TABLE IF NOT EXISTS programs (id TEXT PRIMARY KEY, day INTEGER NOT NULL);
      -- drawn_ms: only for a gateway from before compute time went by cost, should one be deployed again.
      CREATE TABLE IF NOT EXISTS periods (plan TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, included_ms INTEGER, drawn_ms INTEGER,
        extra_ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (plan, start_ms));
      -- due_ms: when to send it next; null once it is taken.
      CREATE TABLE IF NOT EXISTS extra_uses (period_start INTEGER NOT NULL, seq INTEGER NOT NULL, ms INTEGER NOT NULL, due_ms INTEGER, PRIMARY KEY (period_start, seq));
      CREATE TABLE IF NOT EXISTS notices (plan TEXT NOT NULL, period_start INTEGER NOT NULL, kind TEXT NOT NULL, bot TEXT NOT NULL, due_ms INTEGER,
        PRIMARY KEY (plan, period_start, kind));
      CREATE TABLE IF NOT EXISTS spans (from_ms INTEGER PRIMARY KEY, plan TEXT NOT NULL, period_start INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS costs (hour_ms INTEGER NOT NULL, bot TEXT NOT NULL, settled INTEGER NOT NULL, clock_ms INTEGER NOT NULL,
        cpu_usd REAL NOT NULL, memory_usd REAL NOT NULL, disk_usd REAL NOT NULL,
        paid_cpu_usd REAL NOT NULL, paid_memory_usd REAL NOT NULL, paid_disk_usd REAL NOT NULL, stored_bytes REAL NOT NULL,
        PRIMARY KEY (hour_ms, bot)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS space_uses (hour_ms INTEGER PRIMARY KEY, ms INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS charges_day ON charges (day);
      CREATE INDEX IF NOT EXISTS tickets_request ON tickets (request_hash, status);
      CREATE INDEX IF NOT EXISTS tickets_machine_request ON tickets (token, request_hash, status);
    `);
    if (!this.sql.exec<{ name: string }>("PRAGMA table_info(awake)").toArray().some((c) => c.name === "legacy")) {
      this.sql.exec("ALTER TABLE awake ADD COLUMN legacy INTEGER NOT NULL DEFAULT 1");
    }
    this.sql.exec("CREATE INDEX IF NOT EXISTS awake_legacy ON awake (to_ms) WHERE legacy = 1");
    if (!this.sql.exec<{ name: string }>("PRAGMA table_info(periods)").toArray().some((c) => c.name === "extra_ms")) {
      this.sql.exec("ALTER TABLE periods ADD COLUMN extra_ms INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('usage_intervals') WHERE name = 'cloud'").toArray().length) {
      this.sql.exec(`DROP VIEW IF EXISTS usage_intervals;
        CREATE VIEW usage_intervals AS
          SELECT bot, from_ms, to_ms, from_ms AS latest_start_ms, 0 AS cloud FROM awake WHERE legacy = 1
          UNION ALL SELECT bot, from_ms, to_ms, CASE WHEN generation = ${HOURLY_PROGRAM_GENERATION} THEN from_ms + ${HOUR_MS} - 1 ELSE from_ms END,
            generation = ${HOURLY_PROGRAM_GENERATION}
          FROM work WHERE to_ms IS NOT NULL`);
    }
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

  meteredBotIds(): string[] {
    return this.sql.exec<{ bot: string }>("SELECT bot FROM awake UNION SELECT bot FROM work UNION SELECT bot FROM permits").toArray().map((row) => row.bot);
  }

  /** Physical uptime is separate from usage: only rows predating work intervals count toward the plan. The bot's permit
   * ends with it. While the end of its use is still to come, a permit cut to the stretch bounds how long that took. */
  async observed(bot: string, generation: number, fromMs: number, toMs: number): Promise<void> {
    this.sql.exec(
      "INSERT INTO awake (bot, generation, from_ms, to_ms, legacy) VALUES (?, ?, ?, ?, 0) ON CONFLICT (bot, generation) DO NOTHING",
      bot, generation, fromMs, toMs,
    );
    this.sql.exec("DELETE FROM permits WHERE bot = ?1 AND from_ms <= ?2 AND NOT EXISTS (SELECT 1 FROM work WHERE bot = ?1 AND to_ms IS NULL)", bot, toMs);
    this.sql.exec("UPDATE permits SET until_ms = MIN(until_ms, ?2) WHERE bot = ?1 AND from_ms <= ?2", bot, toMs);
  }

  async recordWork({ bot, generation, seq, fromMs, toMs }: WorkInterval): Promise<void> {
    this.sql.exec(
      `INSERT INTO work (bot, generation, seq, from_ms, to_ms) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (bot, generation, seq) DO UPDATE SET to_ms = excluded.to_ms WHERE work.to_ms IS NULL`,
      bot, generation, seq, fromMs, toMs,
    );
  }

  private setting(key: string): string | null {
    return this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key).toArray()[0]?.value ?? null;
  }

  private set(key: string, value: string | number): void {
    this.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", key, String(value));
  }

  /** What the account's owner lets extra hours cost a month, as far as its plan allows it now. */
  private extraLimitUsd(terms: PlanTerms | null, now: number): number {
    return Math.min(Number(this.setting("extra_usd") ?? 0), extraMostUsd(terms, now));
  }

  /** The period `now` counts in, on the terms it opened with; the beta's, which nobody pays for, has what Plus includes
   * now. When the account's plan or period changed, a new span starts where the last one stopped counting, so every
   * moment of use belongs to one period. */
  private periodNow(terms: PlanTerms | null, now: number): OpenPeriod {
    const due = periodAt(terms, now);
    const opened = (where: string, ...values: SqlStorageValue[]) => this.sql.exec<OpenPeriod>(`SELECT ${OPEN_PERIOD} FROM periods p ${where}`, ...values).toArray()[0];
    const last = opened("JOIN spans s ON s.plan = p.plan AND s.period_start = p.start_ms ORDER BY s.from_ms DESC LIMIT 1");
    const beta = terms?.beta ?? false;
    if (last?.plan === due.plan && last.start === due.start && last.end === due.end && (!beta || last.includedMs === due.includedMs)) return last;
    this.sql.exec(
      `INSERT INTO periods (plan, start_ms, end_ms, included_ms, extra_ms) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (plan, start_ms) DO UPDATE SET end_ms = excluded.end_ms, included_ms = iif(?6, excluded.included_ms, included_ms)`,
      due.plan, due.start, due.end, due.includedMs, extraMsOf(this.extraLimitUsd(terms, now)), Number(beta),
    );
    if (last?.plan !== due.plan || last.start !== due.start) {
      const from = last ? Math.max(due.start, Math.min(last.end, now)) : due.start;
      this.sql.exec("INSERT OR REPLACE INTO spans (from_ms, plan, period_start) VALUES (?, ?, ?)", from, due.plan, due.start);
    }
    return opened("WHERE p.plan = ? AND p.start_ms = ?", due.plan, due.start)!;
  }

  private clock(from: number, to: number, now: number, starts: string | null = null): Clock[] {
    return this.sql.exec<Clock>(
      `WITH used AS (
         SELECT bot, latest_start_ms, cloud, MIN(to_ms, ?2) - MAX(from_ms, ?1) AS ended, 0 AS running
         FROM usage_intervals WHERE to_ms > ?1 AND from_ms < ?2
         UNION ALL
         SELECT w.bot, w.from_ms, 0, 0, MAX(0, MIN(?2, ?3, p.until_ms) - MAX(w.from_ms, ?1))
         FROM work w JOIN permits p ON w.bot = p.bot WHERE w.to_ms IS NULL
       )
       SELECT bot, SUM(iif(cloud, 0, ended)) AS ended, SUM(running) AS running, SUM(iif(cloud, ended, 0)) AS cloud,
              SUM(iif(?4 IS NULL OR latest_start_ms >= json_extract(?4, '$.' || bot), 0, ended + running)) AS earlier
       FROM used GROUP BY bot`, from, to, now, starts,
    ).toArray();
  }

  /** What is known of the cost of each bot's machine between two moments. An hour that either cuts gives the share of
   * its time that lies between them. */
  private known(from: number, to: number, now: number): Map<string, Known> {
    const read = (where: string, ...values: number[]) => this.sql.exec<Known>(
      `SELECT bot, SUM(clock_ms) AS clockMs, SUM(paid_cpu_usd) AS cpu, SUM(paid_memory_usd) AS memory, SUM(paid_disk_usd) AS disk
       FROM costs WHERE ${where} GROUP BY bot HAVING clockMs > 0`, ...values,
    ).toArray();
    const bots = new Map(read("hour_ms >= ? AND hour_ms <= ?", from, to - HOUR_MS).map((known) => [known.bot, known]));
    const cut = [from, to].map(hourOf).filter((hour, i, all) => all.indexOf(hour) === i && hour < to && (hour < from || hour + HOUR_MS > to));
    for (const hour of cut) {
      const on = (start: number, end: number) => new Map(this.clock(start, end, now).map(({ bot, ended, running }) => [bot, ended + running]));
      const [part, whole] = [on(Math.max(hour, from), Math.min(hour + HOUR_MS, to)), on(hour, hour + HOUR_MS)];
      for (const { bot, clockMs, cpu, memory, disk } of read("hour_ms = ?", hour)) {
        const share = (part.get(bot) ?? 0) / (whole.get(bot) || 1);
        const sum = bots.get(bot);
        bots.set(bot, {
          bot, clockMs: (sum?.clockMs ?? 0) + clockMs * share,
          cpu: (sum?.cpu ?? 0) + cpu * share, memory: (sum?.memory ?? 0) + memory * share, disk: (sum?.disk ?? 0) + disk * share,
        });
      }
    }
    return bots;
  }

  /** How much compute time a bot takes for each hour by the clock, from its latest time whose cost is known. */
  private pace(bot: string, now: number): number {
    let usd = 0;
    let clockMs = 0;
    for (const row of this.sql.exec<{ usd: number; ms: number }>(
      `SELECT paid_cpu_usd + paid_memory_usd + paid_disk_usd AS usd, clock_ms AS ms FROM costs
       WHERE bot = ? AND clock_ms > 0 AND hour_ms > ? ORDER BY hour_ms DESC`, bot, now - PACE_BACK_MS,
    )) {
      usd += row.usd;
      clockMs += row.ms;
      if (clockMs >= PACE_MS) return msOf(usd) / clockMs;
    }
    return 1;
  }

  /** What each bot used between two moments: what its machine cost in the time that counts toward the account, and for
   * the time whose cost nobody knows yet, that time at the bot's pace. A null bot groups those not in `botCreatedAt`, and
   * SPACE is what the account stored past its plan in the hours that began between them. */
  private usedBetween(from: number, to: number, now: number, botCreatedAt?: Record<string, number>): Map<string | null, BotUsage> {
    const known = this.known(from, to, now);
    const bots = new Map<string | null, BotUsage>();
    for (const { bot, ended, running, cloud, earlier } of this.clock(from, to, now, botCreatedAt ? JSON.stringify(botCreatedAt) : null)) {
      const { clockMs = 0, cpu = 0, memory = 0, disk = 0 } = known.get(bot) ?? {};
      const unknown = Math.max(0, ended + running - clockMs);
      const still = Math.min(running, unknown);
      const pace = unknown > 0 ? this.pace(bot, now) : 1;
      const used: BotUsage = { usedMs: msOf(cpu + memory + disk) + (unknown - still) * pace + cloud, runningMs: still * pace, onMs: ended + running, cloudMs: cloud, cpu, memory, disk };
      const gone = earlier / (ended + running + cloud || 1);
      if (gone < 1) add(bots, bot, used, 1 - gone);
      if (gone > 0) add(bots, null, used, gone);
    }
    const usedMs = this.spaceMs(from, to);
    if (usedMs > 0) add(bots, SPACE, { usedMs, runningMs: 0, onMs: 0, cloudMs: 0, cpu: 0, memory: 0, disk: 0 }, 1);
    return bots;
  }

  private spaceMs(from: number, to: number): number {
    return this.sql.exec<{ ms: number }>("SELECT COALESCE(SUM(ms), 0) AS ms FROM space_uses WHERE hour_ms >= ? AND hour_ms < ?", from, to).one().ms;
  }

  /** What each bot used in a period, which counts in more than one span when another plan ran in between. */
  private usedIn(period: Period, now: number, botCreatedAt?: Record<string, number>): Map<string | null, BotUsage> {
    const spans = this.sql.exec<{ from: number; to: number }>(
      `SELECT from_ms AS "from", MIN(?3, next_ms) AS "to"
       FROM (SELECT *, COALESCE(LEAD(from_ms) OVER (ORDER BY from_ms), ?3) AS next_ms FROM spans) WHERE plan = ?1 AND period_start = ?2 AND from_ms < ?3`,
      period.plan, period.start, period.end,
    ).toArray();
    const bots = new Map<string | null, BotUsage>();
    for (const { from, to } of spans) for (const [bot, used] of this.usedBetween(from, to, now, botCreatedAt)) add(bots, bot, used, 1);
    return bots;
  }

  private meter(terms: PlanTerms | null, now: number, botCreatedAt?: Record<string, number>): Meter & { bots: Map<string | null, BotUsage> } {
    const { extraMs, ...period } = this.periodNow(terms, now);
    const bots = this.usedIn(period, now, botCreatedAt);
    const promised = this.sql.exec<{ bot: string; ms: number }>(
      "SELECT bot, MIN(until_ms, ?2) - MAX(from_ms, ?1) AS ms FROM permits WHERE until_ms > ?1 AND from_ms < ?2", now, period.end,
    ).toArray();
    return {
      period, extraMs, bots,
      usedMs: total(bots, "usedMs"),
      runningMs: total(bots, "runningMs"),
      promisedMs: promised.reduce((sum, { bot, ms }) => sum + ms * this.pace(bot, now), 0),
    };
  }

  /** The disks of `bots` at some moment, the largest first, each as last known within the day before. */
  private disks(bots: readonly string[], at: number): { bot: string; bytes: number }[] {
    return this.sql.exec<{ bot: string; bytes: number; hour: number }>(
      `SELECT bot, stored_bytes AS bytes, MAX(hour_ms) AS hour FROM costs
       WHERE hour_ms > ?1 - ${DAY_MS} AND hour_ms <= ?1 AND bot IN (SELECT value FROM json_each(?2)) GROUP BY bot ORDER BY bytes DESC`, at, JSON.stringify(bots),
    ).toArray();
  }

  private storedBytes({ bots, filesBytes }: AccountData, at: number): number {
    return this.disks(bots, at).reduce((sum, { bytes }) => sum + bytes, filesBytes);
  }

  async meterState(account: AccountId, now: number, botCreatedAt?: Record<string, number>, filesBytes = 0): Promise<MeterState> {
    const terms = await accountPlan(this.env, account);
    const meter = this.meter(terms, now, botCreatedAt);
    const { period, extraMs, usedMs, runningMs, promisedMs } = meter;
    const seconds = (ms: number) => Math.round(ms / 1000);
    const usedSeconds = seconds(usedMs);
    const runningSeconds = seconds(usedMs + runningMs) - usedSeconds;
    const recentFrom = now - FORECAST_DAYS * 24 * HOUR_MS;
    const goesBack = this.sql.exec("SELECT 1 FROM usage_intervals WHERE to_ms <= ? LIMIT 1", recentFrom).toArray().length > 0;
    const recent = goesBack ? this.usedBetween(recentFrom, now, now) : null;
    const { spaceBytes } = PLANS[period.plan];
    const bytes = this.storedBytes({ bots: Object.keys(botCreatedAt ?? {}), filesBytes }, now);
    return {
      plan: period.plan, periodStart: period.start, periodEnd: period.end,
      includedSeconds: period.includedMs === null ? null : seconds(period.includedMs),
      extraSeconds: seconds(extraMs), extraLimitUsd: this.extraLimitUsd(terms, now),
      usedSeconds, runningSeconds, heldSeconds: runningSeconds + Math.ceil(promisedMs / 1000),
      recentSeconds: recent && seconds(total(recent, "usedMs") + total(recent, "runningMs")),
      byBot: [...meter.bots].filter(([bot]) => bot !== SPACE).map(([bot, used]) => botUse(bot, used)).sort((a, b) => b.seconds - a.seconds || (a.bot ?? "").localeCompare(b.bot ?? "")),
      space: spaceBytes === null ? null : {
        bytes, includedBytes: spaceBytes, countsFrom: bytes > spaceBytes ? this.spaceCountsFrom(now) : null, seconds: seconds(meter.bots.get(SPACE)?.usedMs ?? 0),
      },
    };
  }

  /** A window of compute time for a bot the pool is about to start, or to keep running past its permit. Nothing waits
   * between the sums and the reservation, so the account's bots cannot together take more than is left. */
  async permit(account: AccountId, bot: string, now: number): Promise<PermitAnswer> {
    this.sql.exec("INSERT OR IGNORE INTO settings (key, value) VALUES ('account', ?)", account);
    const terms = await accountPlan(this.env, account);
    const meter = this.meter(terms, now);
    const left = leftMs(meter);
    if (left < LEAST_MS) return { ok: false, ...(await this.refuse(meter, terms)) };
    const held = this.sql.exec<{ until_ms: number }>("SELECT until_ms FROM permits WHERE bot = ?", bot).toArray()[0]?.until_ms ?? now;
    const until = Math.max(held, now + windowMs(left / this.pace(bot, now) + Math.max(0, held - now)));
    this.sql.exec("INSERT INTO permits (bot, from_ms, until_ms) VALUES (?, ?, ?) ON CONFLICT (bot) DO UPDATE SET until_ms = excluded.until_ms", bot, now, until);
    return { ok: true, until, running: PLANS[meter.period.plan].running };
  }

  /** Takes what the account's machines cost lately, from the start of an hour on, which can still change a little.
   * `running`: those of its bots that run. */
  async watch(account: AccountId, machines: readonly MachineCosts[], running: readonly Alone[], now: number): Promise<Watched> {
    this.sql.exec("INSERT OR IGNORE INTO settings (key, value) VALUES ('account', ?)", account);
    for (const hour of new Set(machines.flatMap(({ minutes }) => minutes.map(({ at }) => hourOf(at))))) this.keepCosts(hour, machines, false);
    const terms = await accountPlan(this.env, account);
    const meter = this.meter(terms, now);
    const metered = meter.period.includedMs !== null;
    await this.noteUse(meter, running.map(({ bot }) => bot), now);
    return {
      refusal: fits(meter, LEAST_MS) ? null : await this.refuse(meter, terms),
      alone: running.flatMap(({ bot, since, limitMs = metered ? ALONE_MS : null }) => {
        if (limitMs === null) return [];
        const { usedMs = 0, runningMs = 0 } = this.usedBetween(since, now, now).get(bot) ?? {};
        return usedMs + runningMs >= limitMs ? [{ bot, limitMs }] : [];
      }),
      fast: metered ? running.flatMap(({ bot }) => {
        const { upSince = null, minutes = [] } = machines.find((m) => m.bot === bot && m.upSince !== null) ?? {};
        const pace = fastPace(minutes.filter(({ at }) => at >= upSince!));
        return pace === null ? [] : [{ bot, pace }];
      }) : [],
    };
  }

  /** Has the Desk hear once a period that most of its time is used, and that its bots now use extra hours. A period whose
   * time is all used without any says so by itself, as its bots stop. */
  private async noteUse({ period, extraMs, usedMs, runningMs, bots }: ReturnType<Ledger["meter"]>, running: readonly string[], now: number): Promise<void> {
    const used = usedMs + runningMs;
    if (!running.length || period.includedMs === null || used < period.includedMs * MOST_USED || (used >= period.includedMs && extraMs === 0)) return;
    const usedBy = (bot: string) => (bots.get(bot)?.usedMs ?? 0) + (bots.get(bot)?.runningMs ?? 0);
    const bot = running.toSorted((a, b) => usedBy(b) - usedBy(a))[0]!;
    const kind: HoursNotice["kind"] = used >= period.includedMs ? "extra" : "most";
    if (!this.sql.exec("INSERT OR IGNORE INTO notices (plan, period_start, kind, bot, due_ms) VALUES (?, ?, ?, ?, ?)", period.plan, period.start, kind, bot, now).rowsWritten) return;
    if (kind === "extra") this.sql.exec("INSERT INTO notices (plan, period_start, kind, bot) VALUES (?, ?, 'most', ?) ON CONFLICT DO UPDATE SET due_ms = NULL", period.plan, period.start, bot);
    await this.schedule();
  }

  /** Lets extra hours cost up to `usd` a month from now on, 0 for none. What the period used of them stays charged, and
   * bots that waited for time go on. */
  async setExtra(account: AccountId, usd: number, now: number): Promise<{ ok: true } | { error: string }> {
    const terms = await accountPlan(this.env, account);
    const most = extraMostUsd(terms, now);
    if (most === 0 && usd !== 0) return { error: "Extra hours come with a paid Plus." };
    if (!Number.isInteger(usd) || usd < 0 || usd > most) return { error: `Pick a whole amount of up to $${most} a month.` };
    this.set("extra_usd", usd);
    const meter = this.meter(terms, now);
    const { plan, start } = meter.period;
    this.sql.exec("UPDATE periods SET extra_ms = MAX(?, ?) WHERE plan = ? AND start_ms = ?", extraMsOf(usd), Math.ceil(extraUsedMs(meter, meter.usedMs + meter.runningMs)), plan, start);
    await this.resumeSoon(now);
    return { ok: true };
  }

  /** Notes that someone waits for time, so the alarm tells the Desk once there is some. */
  private async refuse(meter: Meter, account: AccountPlan | null): Promise<Refusal> {
    this.set("refused", crypto.randomUUID());
    this.set("resume_at", meter.period.end);
    await this.schedule();
    const now = Date.now();
    return refusal(meter, { plus: offersTo(this.env, account, now).plus, extraMostUsd: extraMostUsd(account, now) });
  }

  /** Gives back what a bot that never started, or no longer waits to, was promised; `until` names that promise, so one
   * made since stays. */
  async releasePermit(bot: string, until: number): Promise<void> {
    this.sql.exec("DELETE FROM permits WHERE bot = ? AND until_ms = ?", bot, until);
  }

  /** The account's plan was just written: its use counts on the new terms from now on, and what waited for time goes
   * on. Answers how many bots the plan runs at once. */
  async planChanged(account: AccountId, now: number): Promise<number | null> {
    const terms = await accountPlan(this.env, account);
    const { plan } = this.periodNow(terms, now);
    await this.resumeSoon(now);
    return PLANS[plan].running;
  }

  /** By the alarm, which tries again until the Desk was told. */
  private async resumeSoon(now: number): Promise<void> {
    if (this.setting("refused") === null) return;
    this.set("resume_at", now);
    await this.schedule();
  }

  /** The alarm at the next thing due, from the rows. */
  private async schedule(): Promise<void> {
    const { at } = this.sql.exec<{ at: number | null }>(
      `SELECT MIN(at) AS at FROM (SELECT MIN(due_ms) AS at FROM extra_uses UNION ALL SELECT MIN(due_ms) FROM notices
       UNION ALL SELECT COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'resume_at'), 0) FROM settings WHERE key = 'refused')`,
    ).one();
    if (at === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(at, Date.now()));
  }

  async alarm(): Promise<void> {
    const account = this.setting("account");
    if (account === null) return;
    const now = Date.now();
    await Promise.all([this.resume(accountId(account), now), this.charge(accountId(account), now), this.tellUse(accountId(account), now)]);
    await this.schedule();
  }

  /** Someone was refused compute time: once there is some again, bought or with a new period, the Desk hears of it. */
  private async resume(account: AccountId, now: number): Promise<void> {
    const refused = this.setting("refused");
    if (refused === null || Number(this.setting("resume_at") ?? 0) > now) return;
    const meter = this.meter(await accountPlan(this.env, account), now);
    if (leftMs(meter) < LEAST_MS) return this.set("resume_at", meter.period.end);
    try {
      await this.env.NOTICES?.hoursBack?.(account);
    } catch (error) {
      console.log(JSON.stringify({ event: "ledger.hours_back_failed", account, message: String(error) }));
      return this.set("resume_at", now + TELL_AGAIN_MS);
    }
    this.sql.exec("DELETE FROM settings WHERE key = 'refused' AND value = ?", refused);
  }

  private async charge(account: AccountId, now: number): Promise<void> {
    const due = this.sql.exec<{ period_start: number; seq: number; ms: number }>(
      "SELECT period_start, seq, ms FROM extra_uses WHERE due_ms <= ? ORDER BY period_start, seq LIMIT ?", now, CHARGED_AT_ONCE,
    ).toArray();
    if (!due.length) return;
    const settle = (at: number | null) => due.forEach(({ period_start, seq }) => this.sql.exec("UPDATE extra_uses SET due_ms = ? WHERE period_start = ? AND seq = ?", at, period_start, seq));
    try {
      await chargeExtra(this.env, account, due.map(({ period_start, seq, ms }) => ({ id: `${period_start}:${seq}`, hours: ms / HOUR_MS })));
      settle(null);
    } catch (error) {
      console.log(JSON.stringify({ event: "ledger.extra_not_charged", account, uses: due.length, message: String(error) }));
      settle(now + CHARGE_AGAIN_MS);
    }
  }

  private async tellUse(account: AccountId, now: number): Promise<void> {
    const due = this.sql.exec<{ kind: HoursNotice["kind"] | "space"; bot: string } & OpenPeriod>(
      `SELECT n.kind, n.bot, ${OPEN_PERIOD} FROM notices n JOIN periods p ON p.plan = n.plan AND p.start_ms = n.period_start WHERE n.due_ms <= ?`, now,
    ).toArray();
    for (const { kind, bot, ...period } of due) {
      const told = await (kind === "space" ? this.tellSpace(account, bot as BotId, period, now) : this.tellHours(account, bot as BotId, kind, period)).then(() => true, (error: unknown) => {
        console.log(JSON.stringify({ event: "ledger.notice_failed", account, kind, message: String(error) }));
        return false;
      });
      this.sql.exec("UPDATE notices SET due_ms = ? WHERE plan = ? AND period_start = ? AND kind = ?", told ? null : now + TELL_AGAIN_MS, period.plan, period.start, kind);
    }
  }

  private async tellHours(account: AccountId, bot: BotId, kind: HoursNotice["kind"], { end, includedMs, extraMs }: OpenPeriod): Promise<void> {
    const extra = extraMs > 0 ? { hourUsd: EXTRA_HOUR_USD, limitUsd: extraUsdOf(extraMs) } : null;
    await this.env.NOTICES?.hoursNotice?.(account, bot, { kind, includedHours: includedMs! / HOUR_MS, extra, resetsAt: end });
  }

  private async tellSpace(account: AccountId, bot: BotId, { plan }: OpenPeriod, now: number): Promise<void> {
    const includedBytes = PLANS[plan].spaceBytes;
    const data = this.lastData();
    if (includedBytes === null || !data) return;
    const bytes = this.storedBytes(data, now);
    if (bytes > includedBytes) await this.env.NOTICES?.spaceNotice?.(account, bot, { bytes, includedBytes, countsFrom: this.spaceCountsFrom(now), gbDaySeconds: SPACE_GB_DAY_MS / 1000 });
  }

  /** Counts a run of a bot's program in the cloud, or says why no time is left for it, just as a wake would, but never
   * to a bot whose computer is on. `program` names its isolate. */
  async program(account: AccountId, bot: string, program: string, now: number): Promise<ProgramPermit> {
    this.sql.exec("INSERT OR IGNORE INTO settings (key, value) VALUES ('account', ?)", account);
    const terms = await accountPlan(this.env, account);
    const day = Math.floor(now / DAY_MS);
    const known = this.sql.exec("SELECT 1 FROM programs WHERE id = ? AND day = ?", program, day).toArray().length > 0;
    const on = this.sql.exec("SELECT 1 FROM work WHERE bot = ? AND to_ms IS NULL LIMIT 1", bot).toArray().length > 0;
    const ms = (known ? 0 : PROGRAM_DAY_MS) + (on ? 0 : PROGRAM_RUN_MS);
    if (ms === 0) return { ok: true };
    const meter = this.meter(terms, now);
    if (!on && !fits(meter, ms)) return { ok: false, ...(await this.refuse(meter, terms)) };
    this.sql.exec("DELETE FROM programs WHERE day < ?", day);
    this.sql.exec("INSERT OR IGNORE INTO programs (id, day) VALUES (?, ?)", program, day);
    const hour = Math.floor(now / HOUR_MS);
    this.sql.exec(
      `INSERT INTO work (bot, generation, seq, from_ms, to_ms) VALUES (?1, ${HOURLY_PROGRAM_GENERATION}, ?2, ?3, ?3 + ?4)
       ON CONFLICT (bot, generation, seq) DO UPDATE SET to_ms = to_ms + ?4`,
      bot, hour, hour * HOUR_MS, ms,
    );
    return { ok: true };
  }

  /** Takes what the account's machines cost in the hour from `hour`, which no longer changes. */
  async recordCosts(hour: number, machines: readonly MachineCosts[]): Promise<void> {
    this.keepCosts(hour, machines, true);
    const now = Date.now();
    await this.countSpace(hour, now);
    await this.chargeUpTo(hour, now);
  }

  /** When what the account stores past its plan starts to use compute time, if it goes on from `now`. */
  private spaceCountsFrom(now: number): number {
    return Number(this.setting("space_over_since") ?? now) + SPACE_GRACE_MS;
  }

  /** What the Desk last said the account has. */
  private lastData(): (AccountData & { at: number }) | null {
    const last = this.setting("account_data");
    return last === null ? null : JSON.parse(last);
  }

  /** Counts what the account stored in an hour that settled. Its owner hears once a period that it is more than the plan
   * includes, and once it was for three days, the rest uses compute time. */
  private async countSpace(hour: number, now: number): Promise<void> {
    const account = this.setting("account");
    if (account === null) return;
    const { plan, start } = this.periodNow(await accountPlan(this.env, accountId(account)), now);
    const { spaceBytes } = PLANS[plan];
    const data = spaceBytes === null ? null : await this.accountData(accountId(account), spaceBytes, hour, now);
    const past = data ? this.storedBytes(data, hour) - spaceBytes! : 0;
    if (!data || past <= 0) {
      this.sql.exec("DELETE FROM settings WHERE key = 'space_over_since'");
      return;
    }
    if (this.setting("space_over_since") === null) {
      if (now - hour > DAY_MS) return;
      this.set("space_over_since", now);
    }
    const largest = this.disks(data.bots, hour)[0];
    if (largest) this.sql.exec("INSERT OR IGNORE INTO notices (plan, period_start, kind, bot, due_ms) VALUES (?, ?, 'space', ?, ?)", plan, start, largest.bot, now);
    if (hour >= this.spaceCountsFrom(now)) this.sql.exec("INSERT OR REPLACE INTO space_uses (hour_ms, ms) VALUES (?, ?)", hour, Math.round(spaceMs(past)));
  }

  /** What the account has. Its Desk is asked once a day, and again before anything past `spaceBytes` counts. */
  private async accountData(account: AccountId, spaceBytes: number, hour: number, now: number): Promise<AccountData | null> {
    const last = this.lastData();
    if (last && now - last.at < DAY_MS && this.storedBytes(last, hour) <= spaceBytes) return last;
    try {
      const data = await this.env.NOTICES?.accountData?.(account);
      if (data) this.set("account_data", JSON.stringify({ ...data, at: now }));
      return data ?? last;
    } catch (error) {
      console.log(JSON.stringify({ event: "ledger.data_unknown", account, message: String(error) }));
      return last;
    }
  }

  /** Puts down what is to be charged of the time used until the end of an hour that settled. Hours settle in order, so
   * each adds what the period used past its plan since the last. */
  private async chargeUpTo(hour: number, now: number): Promise<void> {
    const to = hour + HOUR_MS;
    for (const { extraMs, ...period } of this.sql.exec<OpenPeriod>(`SELECT ${OPEN_PERIOD} FROM periods p WHERE extra_ms > 0 AND start_ms < ? AND end_ms > ?`, to, hour).toArray()) {
      const bots = this.usedIn({ ...period, end: Math.min(period.end, to) }, now);
      const { charged, seq } = this.sql.exec<{ charged: number; seq: number }>("SELECT COALESCE(SUM(ms), 0) AS charged, COUNT(*) AS seq FROM extra_uses WHERE period_start = ?", period.start).one();
      const steps = Math.floor((extraUsedMs({ period, extraMs }, total(bots, "usedMs") + total(bots, "runningMs")) - charged) / EXTRA_STEP_MS);
      if (steps > 0) this.sql.exec("INSERT INTO extra_uses (period_start, seq, ms, due_ms) VALUES (?, ?, ?, ?)", period.start, seq, steps * EXTRA_STEP_MS, now);
    }
    await this.schedule();
  }

  /** In place of what it had of that hour, unless that was settled and this is not. */
  private keepCosts(hour: number, machines: readonly MachineCosts[], settled: boolean): void {
    type Stretch = { bot: string; start: number; end: number };
    const paid = this.sql.exec<Stretch>(
      `SELECT bot, from_ms AS start, to_ms AS "end" FROM awake WHERE legacy = 1 AND to_ms > ?1 AND from_ms < ?2
       UNION ALL SELECT bot, from_ms, to_ms FROM work WHERE generation != ${HOURLY_PROGRAM_GENERATION} AND to_ms > ?1 AND from_ms < ?2
       UNION ALL SELECT w.bot, w.from_ms, p.until_ms FROM work w JOIN permits p ON w.bot = p.bot WHERE w.to_ms IS NULL AND p.until_ms > ?1 AND w.from_ms < ?2`,
      hour, hour + HOUR_MS,
    ).toArray();
    const up = this.sql.exec<Stretch>('SELECT bot, from_ms AS start, to_ms AS "end" FROM awake WHERE to_ms > ? AND from_ms < ?', hour, hour + HOUR_MS).toArray();
    const bots = new Map<string, { all: [number, number, number]; paid: [number, number, number]; clock: Map<number, number>; storedBytes: number }>();
    for (const { bot, upSince, ...costs } of machines) {
      const minutes = costs.minutes.filter(({ at }) => hourOf(at) === hour);
      if (!minutes.length) continue;
      const paidBy = paid.filter((s) => s.bot === bot);
      const upOf = up.filter((s) => s.bot === bot);
      if (upSince !== null && !upOf.some((s) => s.start === upSince)) upOf.push({ bot, start: upSince, end: Infinity });
      const sum = bots.get(bot) ?? { all: [0, 0, 0], paid: [0, 0, 0], clock: new Map(), storedBytes: 0 };
      for (const { at, cpu, memory, disk } of minutes) {
        const { ms, share } = paidOf(at, paidBy, upOf);
        [cpu, memory, disk].forEach((usd, i) => {
          sum.all[i]! += usd;
          sum.paid[i]! += usd * share;
        });
        sum.clock.set(at, ms);
      }
      sum.storedBytes = minutes.reduce((latest, minute) => (minute.at > latest.at ? minute : latest)).storedBytes;
      bots.set(bot, sum);
    }
    for (const [bot, sum] of bots) {
      const clockMs = [...sum.clock.values()].reduce((ms, minute) => ms + minute, 0);
      this.sql.exec(
        `INSERT INTO costs (hour_ms, bot, settled, clock_ms, cpu_usd, memory_usd, disk_usd, paid_cpu_usd, paid_memory_usd, paid_disk_usd, stored_bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (hour_ms, bot) DO UPDATE SET settled = excluded.settled, clock_ms = excluded.clock_ms, cpu_usd = excluded.cpu_usd, memory_usd = excluded.memory_usd,
           disk_usd = excluded.disk_usd, paid_cpu_usd = excluded.paid_cpu_usd, paid_memory_usd = excluded.paid_memory_usd, paid_disk_usd = excluded.paid_disk_usd,
           stored_bytes = excluded.stored_bytes
         WHERE excluded.settled >= costs.settled`,
        hour, bot, Number(settled), clockMs, ...sum.all, ...sum.paid, sum.storedBytes,
      );
    }
  }

  /** What each bot's machine cost between two whole hours that settled, and the compute time that space past the plan's
   * used in them. */
  async costs(from: number, to: number): Promise<{ bots: BotCost[]; spaceMs: number }> {
    const bots = new Map<string, BotCost>();
    const of = (bot: string) => {
      const found = bots.get(bot) ?? { bot, cpu: 0, memory: 0, disk: 0, paid: 0, clockMs: 0, costMs: 0 };
      bots.set(bot, found);
      return found;
    };
    for (const { bot, ended, running, cloud } of this.clock(from, to, Date.now())) Object.assign(of(bot), { clockMs: ended + running + cloud, costMs: cloud });
    for (const { bot, ...usd } of this.sql.exec<{ bot: string; cpu: number; memory: number; disk: number; paid: number }>(
      `SELECT bot, SUM(cpu_usd) AS cpu, SUM(memory_usd) AS memory, SUM(disk_usd) AS disk, SUM(paid_cpu_usd + paid_memory_usd + paid_disk_usd) AS paid
       FROM costs WHERE hour_ms >= ? AND hour_ms < ? AND settled = 1 GROUP BY bot`, from, to,
    )) {
      const cost = of(bot);
      Object.assign(cost, usd, { costMs: cost.costMs + msOf(usd.paid) });
    }
    return { bots: [...bots.values()], spaceMs: this.spaceMs(from, to) };
  }

  /** When each of the account's machines was on between two moments, one still on included. */
  async onBetween(from: number, to: number): Promise<Span[]> {
    return this.sql.exec<{ start: number; end: number }>(
      `SELECT MAX(from_ms, ?1) AS start, MIN(to_ms, ?2) AS end FROM usage_intervals WHERE NOT cloud AND to_ms > ?1 AND from_ms < ?2
       UNION ALL
       SELECT MAX(w.from_ms, ?1), MIN(p.until_ms, ?2) FROM work w JOIN permits p ON w.bot = p.bot
       WHERE w.to_ms IS NULL AND p.until_ms > ?1 AND w.from_ms < ?2 AND p.until_ms > w.from_ms`, from, to,
    ).toArray();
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
