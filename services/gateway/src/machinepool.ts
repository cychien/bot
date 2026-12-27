// The machine pool: one Durable Object for the whole service, the single decider of every capacity question. Wakes
// and reports from every account's Desk meet here, so two wakes never take one last slot. It owns each machine's
// keep-awake lease, its suspend, and the awake stretches the meter records, because none of those may be decided on
// the machine. Every decision is a pool.ts rule applied before any await; the provider call follows.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import type { Report } from "../../box/src/runtime/release";
import { FOUNDER, legacyIdentity, type AccountId, type BotId, type Identity } from "./identity";
import { ledger } from "./ledger";
import { type AloneTooLong, DAY_MS, HOUR_MS, MINUTE_MS, type MachineCosts, type PlanLimits, RENEW_BEFORE_MS, type Refusal, type Span, type WorkInterval, aloneTooLong, hourOf, totalUsd } from "./meter";
import { type CellFull, type CellId, type Generation, type Hold, type IdleAnswer, type LivenessReport, MachineNameTaken, type MachineName, type MachineOption, type MachineProvider, type MachineRef, type MachineSink, type MachineSpec, type MadeMachine, type MinuteCost, OUT_OF_STOCK, type PagesClosed, type Placed, type ProviderId, type WakeAnswer, type WakeReason, noMoreBots } from "./machine";
import { provider, providerName } from "./machines";
import { SPRITES, spriteUrl } from "./machines/sprites";
import { parseUrlAuth, setUrlAuth, type UrlAuthRequest } from "./sprites";
import {
  type Admitted,
  type AwakeFor,
  type CellLoad,
  type CellSettings,
  type CellState,
  DEFAULT_SETTINGS,
  HELLO_MS,
  HOLD_MS,
  type Host,
  type Resident,
  type Settings,
  type ShareOf,
  type Updating,
  accountAwake,
  admit,
  advanced,
  alerts,
  awake,
  botSlots,
  keepsAwake,
  moved,
  movesAt,
  mute,
  newResident,
  occupied,
  paidFrom,
  paidUntil,
  perAccount,
  place,
  runningLimit,
  storedCellSettings,
  storedSettings,
  sparesToMake,
  reconcile,
  reconcileEveryMs,
  refused,
  left,
  reported,
  room,
  settingsProblems,
  sleepsAt,
  sleepsWithRoom,
  shared,
  stands,
  standingChangesAt,
  startMove,
  stillSlow,
  suspended,
  suspending,
  takesBots,
  toMove,
  toSuspend,
  visitsOver,
  unlined,
  usualWake,
  waitingForCell,
  woken,
} from "./pool";
import { kek, seal, unseal } from "./seal";

const SPARE_RETRY_MS = 10 * 60_000;
const LIMIT_RECHECK_MS = 60_000;
const METER_RETRY_MS = 10_000;
/** A deploy resets a Durable Object under a call to it; the next one gets its answer. */
const PERMIT_TRIES = 3;
const NO_PERMIT = "This account's compute time could not be checked. Try again in a minute.";
const MOVE_RETRY_MS = 60_000;
/** `untilMs`: when the account stops paying, unless a report says more by then. */
type PendingWork = WorkInterval & { account: AccountId; machine: MachineName; untilMs: number | null };
/** `since`: when the machine first reported this revision. */
type RuntimeReport = Report & { at: number; since?: number };
/** Compute time a bot holds, and when to ask for more. */
interface Permit {
  until: number;
  askAt: number;
}
type PermitReply = "granted" | "unanswered" | Refusal;
type WhyStopped = "unanswered" | Refusal | AloneTooLong;
/** How many names a new bot's fork tries: its own, then fresh ones beside machines the pool does not own. */
const NAME_TRIES = 3;

/** Asked to sleep, and still busy or refused by the provider: the next try waits this long. */
const SLEEP_RETRY_MS = 10_000;
/** How long a bot with nobody there is held for one release of the software it runs. */
const UPDATE_MS = 2 * 60_000;

/** A lease is renewed once less than this is left of it. */
const RENEW_LEASE_MS = 2 * 60_000;
/** One that the provider refused is asked for again this soon, before its own idle timeout ends. */
const HOLD_AGAIN_MS = 5_000;

/** An hour's cost is read this long after the hour ended, when the provider no longer changes it. */
const COST_SETTLES_MS = 3 * HOUR_MS;
const COST_RETRY_MS = 10 * 60_000;
/** How far back a cell's first hour lies, at most. */
const COST_BACK_MS = 7 * DAY_MS;
/** While machines run, their cost is read this often too, up to this long ago, when it changes only a little yet. */
const LOOK_EVERY_MS = 3 * MINUTE_MS;
const LOOK_BEHIND_MS = 4 * MINUTE_MS;
/** The last part of what a look read, still changing then, is read again by the next. */
const LOOK_AGAIN_MS = 10 * MINUTE_MS;

interface Cell {
  provider: ProviderId;
  cell: CellId;
  state: CellState;
  /** When the provider was last read for this cell. */
  reconciledAt: number;
  /** The first hour whose cost is not recorded yet, and when to read it. */
  costHour: number;
  costAt: number;
  /** Up to when the last look read, and the earliest time for the next. */
  lookedTo: number;
  lookAt: number;
}

/** How a provider's machine starts the box: the command, the environment besides the token, and how long. */
export interface BoxStart {
  argv: string[];
  env: Record<string, string>;
  timeoutMs: number;
}

export interface PoolView {
  settings: Settings;
  /** What the owner should act on: a cell nearly or wholly sold out, or running near its limit at peak. */
  alerts: string[];
  cells: {
    provider: ProviderId;
    cell: CellId;
    settings: CellSettings;
    providerLimit: number | null;
    slots: number;
    free: number;
    residents: { machine: MachineName; bot: string | null; phase: Resident["phase"]; standing: string | null; wakeMs: number | null; runtime?: Report & { at: number } }[];
    waiting: number;
  }[];
}



const key = (provider: ProviderId, cell: CellId) => `${provider}:${cell}`;

/** The doorbell's body: `warm` is the Desk's session reference as JSON, passed through to the box unread. */
function renamed(preferred: MachineName): MachineName {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  return `${preferred}-${Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => alphabet[b & 31]).join("")}`;
}

const leaseFailed = (machine: MachineName) => (error: unknown): false => {
  console.log(JSON.stringify({ event: "pool.lease_failed", machine, message: String(error) }));
  return false;
};

function doorbellBody(warm: string | null): string {
  if (warm === null) return JSON.stringify({ warm: null });
  try {
    return JSON.stringify({ warm: JSON.parse(warm) as unknown });
  } catch {
    return JSON.stringify({ warm: null });
  }
}

export class MachinePool extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private config: Settings = DEFAULT_SETTINGS;
  private readonly cells = new Map<string, Cell>();
  private readonly refs = new Map<MachineName, MachineRef>();
  /** Until when each machine's keep-awake lease was last set; absent when released or refused. */
  private readonly leases = new Map<MachineName, number>();
  private readonly awakeFrom = new Map<MachineName, number>();
  private readonly fallingAsleep = new Set<MachineName>();
  private readonly sleepAgainAt = new Map<MachineName, number>();
  /** Rung with no answer yet, which takes long for one that had just begun to fall asleep. Not idle meanwhile. */
  private readonly wakingUp = new Set<MachineName>();
  private moving = false;
  private readonly permits = new Map<MachineName, Permit>();
  /** How many of an account's bots its plan runs at once, as its Ledger last said; null sets no number. */
  private readonly running = new Map<AccountId, number | null>();
  /** After a spare could not be made, the next try waits this long, so a failing provider is not called every second. */
  private sparesRetryAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cells (provider TEXT NOT NULL, cell TEXT NOT NULL, settings TEXT NOT NULL, sealed_token TEXT,
          registered_at INTEGER NOT NULL, PRIMARY KEY (provider, cell));
        CREATE TABLE IF NOT EXISTS residents (machine TEXT PRIMARY KEY, provider TEXT NOT NULL, cell TEXT NOT NULL, origin TEXT NOT NULL,
          account TEXT, bot TEXT, phase TEXT NOT NULL, generation INTEGER NOT NULL, report TEXT, idle_since INTEGER, since INTEGER NOT NULL,
          lease_until INTEGER, awake_from INTEGER);
        CREATE UNIQUE INDEX IF NOT EXISTS residents_owner ON residents (account, bot) WHERE account IS NOT NULL;
        CREATE TABLE IF NOT EXISTS runtime_reports (machine TEXT PRIMARY KEY, body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pending_work (machine TEXT, account TEXT, bot TEXT, generation INTEGER, seq INTEGER,
          fromMs INTEGER NOT NULL, toMs INTEGER, retryAt INTEGER, PRIMARY KEY (machine, generation, seq));
        CREATE UNIQUE INDEX IF NOT EXISTS open_work ON pending_work (machine, generation) WHERE toMs IS NULL;
        CREATE TABLE IF NOT EXISTS pending_forks (machine TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS pending_starts (machine TEXT PRIMARY KEY, spec TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS waiting (machine TEXT PRIMARY KEY, why TEXT NOT NULL, warm TEXT, at INTEGER NOT NULL, place INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS shares (account TEXT PRIMARY KEY, running INTEGER);
        CREATE TABLE IF NOT EXISTS cost_hours (provider TEXT NOT NULL, cell TEXT NOT NULL, hour_ms INTEGER NOT NULL, unowned_usd REAL NOT NULL,
          PRIMARY KEY (provider, cell, hour_ms)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS gone (machine TEXT PRIMARY KEY, provider TEXT NOT NULL, cell TEXT NOT NULL, account TEXT NOT NULL, bot TEXT NOT NULL,
          at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS gone_cell ON gone (provider, cell, at);
      `);
      if (!this.sql.exec<{ name: string }>("PRAGMA table_info(residents)").toArray().some((c) => c.name === "permit_until")) {
        this.sql.exec("ALTER TABLE residents ADD COLUMN permit_until INTEGER");
      }
      if (!this.sql.exec<{ name: string }>("PRAGMA table_info(residents)").toArray().some((c) => c.name === "host")) {
        this.sql.exec("ALTER TABLE residents ADD COLUMN host TEXT");
        this.sql.exec("ALTER TABLE residents ADD COLUMN restartable INTEGER NOT NULL DEFAULT 0");
      }
      const residentColumns = this.sql.exec<{ name: string }>("PRAGMA table_info(residents)").toArray().map((c) => c.name);
      if (!residentColumns.includes("awake_for")) {
        this.sql.exec("ALTER TABLE residents ADD COLUMN awake_for TEXT NOT NULL DEFAULT 'person'");
        if (residentColumns.includes("unattended")) {
          this.sql.exec("UPDATE residents SET awake_for = 'background' WHERE unattended = 1");
          this.sql.exec("ALTER TABLE residents DROP COLUMN unattended");
        }
      }
      if (!residentColumns.includes("visited_ms")) this.sql.exec("ALTER TABLE residents ADD COLUMN visited_ms INTEGER NOT NULL DEFAULT 0");
      if (!this.sql.exec<{ name: string }>("PRAGMA table_info(pending_work)").toArray().some((c) => c.name === "untilMs")) {
        this.sql.exec("ALTER TABLE pending_work ADD COLUMN untilMs INTEGER");
      }
      if (!this.sql.exec<{ name: string }>("PRAGMA table_info(cells)").toArray().some((c) => c.name === "provider_limit")) {
        this.sql.exec("ALTER TABLE cells ADD COLUMN provider_limit INTEGER");
      }
      this.sql.exec("DELETE FROM residents WHERE machine IN (SELECT machine FROM pending_forks)");
      this.sql.exec("DELETE FROM pending_forks");
      this.load();
    });
  }

  private load(): void {
    for (const map of [this.cells, this.refs, this.leases, this.awakeFrom, this.permits, this.running, this.sleepAgainAt]) map.clear();
    for (const s of this.sql.exec<{ account: string; running: number | null }>("SELECT * FROM shares").toArray()) this.running.set(s.account as AccountId, s.running);
    const body = this.sql.exec("SELECT body FROM settings WHERE id = 1").toArray()[0]?.body;
    this.config = body ? storedSettings(JSON.parse(String(body))) : DEFAULT_SETTINGS;
    for (const c of this.sql.exec("SELECT * FROM cells").toArray()) {
      const state: CellState = { settings: storedCellSettings(JSON.parse(String(c.settings))), residents: new Map(), waiting: [] };
      this.addCell(String(c.provider), String(c.cell), c.provider_limit === null ? state : { ...state, providerLimit: Number(c.provider_limit) });
    }
    for (const r of this.sql.exec("SELECT * FROM residents").toArray()) {
      const cell = this.cells.get(key(String(r.provider), String(r.cell)));
      if (!cell) continue;
      const machine = String(r.machine);
      const owner = r.account === null ? null : { account: String(r.account) as AccountId, bot: String(r.bot) as BotId };
      const resident: Resident = {
        ...newResident(machine, owner, r.phase === "suspending" ? 0 : Number(r.since)),
        phase: String(r.phase) as Resident["phase"],
        generation: Number(r.generation),
        report: r.report === null ? null : (JSON.parse(String(r.report)) as LivenessReport),
        idleSince: r.idle_since === null ? null : Number(r.idle_since),
        ...(r.host === null ? {} : { host: JSON.parse(String(r.host)) as Host }),
        restartable: r.restartable === 1,
        awakeFor: String(r.awake_for) as AwakeFor,
        visitedMs: Number(r.visited_ms),
      };
      (cell.state.residents as Map<MachineName, Resident>).set(machine, resident);
      this.refs.set(machine, { provider: cell.provider, cell: cell.cell, name: machine, origin: String(r.origin) });
      if (r.lease_until !== null) this.leases.set(machine, Number(r.lease_until));
      if (r.awake_from !== null) this.awakeFrom.set(machine, Number(r.awake_from));
      if (r.permit_until !== null) this.permits.set(machine, { until: Number(r.permit_until), askAt: Number(r.permit_until) - RENEW_BEFORE_MS });
    }
    for (const w of this.sql.exec("SELECT * FROM waiting ORDER BY place").toArray()) {
      const ref = this.refs.get(String(w.machine));
      const cell = ref && this.cells.get(key(ref.provider, ref.cell));
      if (cell) cell.state = { ...cell.state, waiting: [...cell.state.waiting, { machine: String(w.machine), why: String(w.why) as WakeReason, warm: w.warm === null ? null : String(w.warm), at: Number(w.at) }] };
    }
  }

  /** A cell that has its row. Its costs go on after the last hour recorded. */
  private addCell(provider: ProviderId, cell: CellId, state: CellState): Cell {
    const last = this.sql.exec<{ at: number | null }>("SELECT MAX(hour_ms) AS at FROM cost_hours WHERE provider = ? AND cell = ?", provider, cell).one().at;
    const { registered_at } = this.sql.exec<{ registered_at: number }>("SELECT registered_at FROM cells WHERE provider = ? AND cell = ?", provider, cell).one();
    const costHour = last === null ? Math.floor(Math.max(registered_at, Date.now() - COST_BACK_MS) / HOUR_MS) * HOUR_MS : last + HOUR_MS;
    const added: Cell = { provider, cell, state, reconciledAt: 0, costHour, costAt: costHour + HOUR_MS + COST_SETTLES_MS, lookedTo: 0, lookAt: 0 };
    this.cells.set(key(provider, cell), added);
    return added;
  }

  /** Writes a cell's residents and line as they stand. */
  private save(cell: Cell): void {
    for (const r of cell.state.residents.values()) {
      const ref = this.refs.get(r.machine)!;
      this.sql.exec(
        `INSERT INTO residents (machine, provider, cell, origin, account, bot, phase, generation, report, idle_since, since, lease_until, awake_from, permit_until, host, restartable, awake_for, visited_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (machine) DO UPDATE SET account = excluded.account, bot = excluded.bot, phase = excluded.phase, generation = excluded.generation, report = excluded.report,
           idle_since = excluded.idle_since, since = excluded.since, lease_until = excluded.lease_until, awake_from = excluded.awake_from,
           permit_until = excluded.permit_until, host = excluded.host, restartable = excluded.restartable, awake_for = excluded.awake_for, visited_ms = excluded.visited_ms`,
        r.machine, cell.provider, cell.cell, ref.origin, r.owner?.account ?? null, r.owner?.bot ?? null, r.phase, r.generation,
        r.report === null ? null : JSON.stringify(r.report), r.idleSince, r.since, this.leases.get(r.machine) ?? null, this.awakeFrom.get(r.machine) ?? null, this.permits.get(r.machine)?.until ?? null,
        JSON.stringify(r.host), Number(r.restartable), r.awakeFor, r.visitedMs,
      );
    }
    const machines = [...cell.state.residents.keys()];
    if (machines.length) this.sql.exec(`DELETE FROM waiting WHERE machine IN (${machines.map(() => "?").join(",")})`, ...machines);
    cell.state.waiting.forEach((w, place) => this.sql.exec("INSERT INTO waiting (machine, why, warm, at, place) VALUES (?, ?, ?, ?, ?)", w.machine, w.why, w.warm, w.at, place));
  }

  private provider(cell: Cell): MachineProvider {
    return provider(this.env, cell.provider, (c) => this.token(cell.provider, c));
  }

  private async token(providerId: ProviderId, cell: CellId): Promise<string> {
    if (providerId === SPRITES && cell === this.env.SPRITES_ORG && this.env.SPRITES_TOKEN) return this.env.SPRITES_TOKEN;
    const sealed = this.sql.exec("SELECT sealed_token FROM cells WHERE provider = ? AND cell = ?", providerId, cell).toArray()[0]?.sealed_token;
    if (!sealed) throw new Error(`No token for ${providerId}:${cell}`);
    return unseal(await kek(this.env), `pool:cells:${providerId}:${cell}`, String(sealed));
  }

  /** The founder's organization is the first cell, registered on first use with the gateway's own Sprites token. */
  private founderCell(): Cell | null {
    const org = this.env.SPRITES_ORG;
    if (!org || !this.env.SPRITES_TOKEN) return null;
    const found = this.cells.get(key(SPRITES, org));
    if (found) return found;
    const settings = { ...this.config.cellDefaults, spares: 0 };
    this.sql.exec("INSERT OR IGNORE INTO cells (provider, cell, settings, sealed_token, registered_at) VALUES (?, ?, ?, NULL, ?)", SPRITES, org, JSON.stringify(settings), Date.now());
    return this.addCell(SPRITES, org, { settings, residents: new Map(), waiting: [] });
  }

  private forking(name: string): boolean {
    return this.sql.exec("SELECT 1 FROM pending_forks WHERE machine = ?", name).toArray().length > 0;
  }

  async wakeOwned(who: Identity, name: string, why: WakeReason, warm: string | null): Promise<WakeAnswer> {
    const ref = await this.ownedMachine(who, name, true);
    if (!ref || this.refs.get(name) !== ref || why === "create" || why === "move") return { kind: "failed", message: "Invalid wake request." };
    return this.wake(who, ref, why, warm);
  }

  async reportOwned(who: Identity, name: string, report: LivenessReport): Promise<Hold> {
    const ref = await this.ownedMachine(who, name, true);
    if (!ref || this.refs.get(name) !== ref) return { generation: report.generation, held: false };
    return this.report(who, ref, report);
  }

  async ownedMachine(who: Identity, name: string, legacy = false): Promise<MachineRef | null> {
    if (typeof name !== "string" || typeof who.account !== "string" || typeof who.bot !== "string") return null;
    let ref = this.refs.get(name);
    if (!ref && legacy && who.account === FOUNDER && this.env.SPRITES_ORG) {
      const cell = this.env.SPRITES_ORG;
      const origin = spriteUrl(cell, name);
      if (!origin) return null;
      const token = await ledger(this.env).machineOwner(name);
      if (!token || (token.bot ?? legacyIdentity(name).bot) !== who.bot) return null;
      ref = this.refs.get(name);
      if (!ref) {
        ref = { provider: SPRITES, cell, name, origin };
        const found = this.adopt(who, ref);
        if ("refused" in found) return null;
        this.save(found.cell);
      }
    }
    if (!ref || this.forking(name)) return null;
    const owner = this.cells.get(key(ref.provider, ref.cell))?.state.residents.get(name)?.owner;
    return owner?.account === who.account && owner.bot === who.bot ? ref : null;
  }

  private readonly lastDelivery = new Map<string, number>();

  async previewAuth(who: Identity, request: UrlAuthRequest) {
    const ref = await this.ownedMachine(who, request.sprite);
    if (!ref || ref.provider !== SPRITES || typeof parseUrlAuth(request, ref.name) === "string") {
      return { status: 403, body: { error: "wrong_sprite" } };
    }
    const answer = await setUrlAuth(await this.token(ref.provider, ref.cell), ref.name, request);
    const cell = this.cells.get(key(ref.provider, ref.cell));
    if (cell && answer.status === 200 && request.auth === "public") {
      cell.state = shared(cell.state, ref.name);
      this.save(cell);
    }
    return answer;
  }

  async deliverSession(who: Identity, name: string, challenge: string, token: string, expiresAt: number): Promise<boolean> {
    const ref = await this.ownedMachine(who, name);
    if (!ref || ref.provider !== SPRITES || spriteUrl(ref.cell, name) !== ref.origin) return false;
    const cell = this.cells.get(key(ref.provider, ref.cell));
    if (!cell) return false;
    await this.foundAwake(cell, name);
    const phase = cell.state.residents.get(name)?.phase;
    if (phase !== "running" && phase !== "waking") return false;
    const now = Date.now();
    if ((this.lastDelivery.get(name) ?? 0) > now) return false;
    this.lastDelivery.set(name, now + 5_000);
    const result = await this.provider(cell).wake(ref, JSON.stringify({ session: { challenge, token, expiresAt } }));
    return "woke" in result;
  }

  async destroyOwned(who: Identity, name: string): Promise<void> {
    this.lastDelivery.delete(name);
    const ref = await this.ownedMachine(who, name);
    if (!ref || this.refs.get(name) !== ref) throw new Error("Machine ownership changed.");
    const cell = this.cells.get(key(ref.provider, ref.cell))!;
    await this.provider(cell).destroy(ref);
    if (this.refs.get(name) === ref) await this.leave(ref);
  }

  async resumeStart(who: Identity, name: string): Promise<MachineSpec | null> {
    const ref = await this.ownedMachine(who, name);
    if (!ref || this.refs.get(name) !== ref) return null;
    const state = this.cells.get(key(ref.provider, ref.cell))!.state;
    if (state.waiting.some((w) => w.machine === name)) return null;
    const row = this.sql.exec("DELETE FROM pending_starts WHERE machine = ? RETURNING spec", name).toArray()[0];
    return row ? JSON.parse(String(row.spec)) : null;
  }

  /** The cell of a machine a Desk names, adopting it as the bot's resident the first time it is seen. A machine the
   * pool knows for another bot is refused. */
  private adopt(who: Identity, ref: MachineRef): { cell: Cell; resident: Resident } | { refused: string } {
    if (ref.provider === SPRITES) this.founderCell();
    const cell = this.cells.get(key(ref.provider, ref.cell));
    if (!cell) return { refused: `${ref.cell} is not a cell of the pool.` };
    if (ref.provider === SPRITES && spriteUrl(ref.cell, ref.name) !== ref.origin) return { refused: `${ref.name} does not live at ${ref.origin}.` };
    const known = cell.state.residents.get(ref.name);
    if (known) {
      if (known.owner?.account !== who.account || known.owner.bot !== who.bot) return { refused: `${ref.name} belongs to another bot.` };
      return { cell, resident: known };
    }
    const resident = newResident(ref.name, { account: who.account, bot: who.bot }, 0);
    cell.state = { ...cell.state, residents: new Map(cell.state.residents).set(ref.name, resident) };
    this.refs.set(ref.name, ref);
    cell.reconciledAt = 0;
    return { cell, resident };
  }

  async runtimeReport(who: Identity, machine: string, state: Report): Promise<boolean> {
    const ref = await this.ownedMachine(who, machine, true);
    if (!ref || this.refs.get(machine) !== ref) return false;
    const now = Date.now();
    const last = this.sql.exec<{ body: string }>("SELECT body FROM runtime_reports WHERE machine = ?", machine).toArray()[0];
    const before = last && (JSON.parse(last.body) as RuntimeReport);
    const since = before?.revision === state.revision ? (before.since ?? now) : now;
    this.sql.exec("INSERT OR REPLACE INTO runtime_reports VALUES (?, ?)", machine, JSON.stringify({ ...state, at: now, since } satisfies RuntimeReport));
    const cell = this.cells.get(key(ref.provider, ref.cell));
    if (cell) this.ctx.waitUntil(this.renewLeases(cell, now).then(() => this.sleepPass(cell)).then(() => this.schedule()));
    return true;
  }

  private updating(): Updating {
    const rows = this.sql.exec<{ machine: string; since: number | null }>(
      "SELECT machine, json_extract(body, '$.since') AS since FROM runtime_reports WHERE json_extract(body, '$.phase') IN ('downloading', 'waiting', 'switching')",
    ).toArray();
    return new Map(rows.map((r) => [r.machine, (r.since ?? 0) + UPDATE_MS]));
  }

  async view(): Promise<PoolView> {
    this.founderCell();
    await this.readLimits(null);
    const now = Date.now();
    const reports = new Map(this.sql.exec<{ machine: string; body: string }>("SELECT * FROM runtime_reports").toArray()
      .map((row) => [row.machine, JSON.parse(row.body) as RuntimeReport]));
    return {
      settings: this.config,
      alerts: alerts(this.loads(null), this.config.pool),
      cells: [...this.cells.values()].map((c) => ({
        provider: c.provider,
        cell: c.cell,
        settings: c.state.settings,
        providerLimit: c.state.providerLimit ?? null,
        slots: botSlots(c.state),
        free: Math.max(0, room(c.state)),
        residents: [...c.state.residents.values()].map((r) => ({
          machine: r.machine,
          runtime: reports.get(r.machine),
          bot: r.owner?.bot ?? null,
          phase: r.phase,
          standing: r.phase === "running" ? stands(r, this.config.sleep, now) : null,
          wakeMs: usualWake(r.host),
        })),
        waiting: c.state.waiting.length,
      })),
    };
  }

  /** The providers a new bot of the account can go to, each out of stock when no cell of it takes bots. A cell whose
   * provider never answered is read first, since its limit decides. */
  async options(account: AccountId, plan: Pick<PlanLimits, "running" | "bots">): Promise<MachineOption[]> {
    this.founderCell();
    await this.readLimits(null);
    const ids = [...new Set([...Object.keys(this.config.providers), ...[...this.cells.values()].map((c) => c.provider)])].filter((id) =>
      [...this.cells.values()].some((c) => c.provider === id && c.state.settings.state !== "retired"),
    );
    const loads = this.loads(null);
    const botLimit = this.fullAt(account, plan.bots);
    return ids.map((id) => ({
      provider: id, name: providerName(id), perAccount: Math.min(perAccount(this.config, id), plan.running ?? Infinity),
      available: botLimit === null && loads.some((l) => l.provider === id && takesBots(l)), ...(botLimit === null ? {} : { botLimit }),
    }));
  }

  /** How many bots the account's plan allows, once it has them. */
  private fullAt(account: AccountId, bots: number | null): number | null {
    const has = [...this.cells.values()].reduce((sum, { state }) => sum + [...state.residents.values()].filter((r) => r.owner?.account === account).length, 0);
    return bots !== null && has >= bots ? bots : null;
  }

  /** The admin page's edit, refused with `settingsProblems`. Placement and admission read it on their next decision. */
  async setSettings(next: Settings, cells: { provider: ProviderId; cell: CellId; settings: CellSettings }[]): Promise<{ ok: true } | { problems: string[] }> {
    this.founderCell();
    const merged = [...this.cells.values()].map((c) => ({ c, settings: cells.find((x) => x.provider === c.provider && x.cell === c.cell)?.settings ?? c.state.settings }));
    const problems = settingsProblems(next, merged.map(({ c, settings }) => ({ cell: c.cell, settings })));
    if (problems.length) return { problems };
    this.config = next;
    this.sql.exec("INSERT INTO settings (id, body) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET body = excluded.body", JSON.stringify({ ...next, version: 2 }));
    for (const { c, settings } of merged) {
      c.state = { ...c.state, settings };
      this.sql.exec("UPDATE cells SET settings = ? WHERE provider = ? AND cell = ?", JSON.stringify(settings), c.provider, c.cell);
    }
    await this.schedule();
    return { ok: true };
  }

  /** A cell the owner made (for Sprites, a Fly organization): its token is checked and sealed, its running limit read,
   * and it opens empty. */
  async registerCell(providerId: ProviderId, cellId: CellId, token: string, settings: CellSettings | null): Promise<{ ok: true; runningLimit: number | null } | { error: string }> {
    let sealed: string;
    try {
      sealed = await seal(await kek(this.env), `pool:cells:${providerId}:${cellId}`, token);
    } catch {
      return { error: "The gateway has no KEK to seal the cell's token with." };
    }
    const probe = provider(this.env, providerId, async () => token);
    let info;
    try {
      info = await probe.cell(cellId);
    } catch (error) {
      return { error: `The token does not read ${cellId}: ${(error as Error).message}` };
    }
    const chosen = settings ?? this.config.cellDefaults;
    const problems = settingsProblems(this.config, [{ cell: cellId, settings: chosen }]);
    if (problems.length) return { error: problems.join(" ") };
    this.sql.exec(
      `INSERT INTO cells (provider, cell, settings, sealed_token, registered_at, provider_limit) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider, cell) DO UPDATE SET sealed_token = excluded.sealed_token, provider_limit = excluded.provider_limit`,
      providerId, cellId, JSON.stringify(chosen), sealed, Date.now(), info.runningLimit,
    );
    const known = this.cells.get(key(providerId, cellId));
    const limit = info.runningLimit === null ? {} : { providerLimit: info.runningLimit };
    if (known) known.state = { ...known.state, ...limit };
    else this.addCell(providerId, cellId, { settings: chosen, residents: new Map(), waiting: [], ...limit });
    return { ok: true, runningLimit: info.runningLimit };
  }

  /** Wake a bot's machine, or say why not yet. Safe to repeat: a queued machine keeps its place. */
  async wake(who: Identity, ref: MachineRef, why: WakeReason, warm: string | null): Promise<WakeAnswer> {
    const found = this.adopt(who, ref);
    if ("refused" in found) return { kind: "failed", message: found.refused };
    const { cell } = found;
    if (cell.reconciledAt === 0) {
      const read = this.reconcileCell(cell, Date.now(), true).catch(() => {});
      if (sleepsWithRoom(cell.state, ref.name)) this.ctx.waitUntil(read);
      else await read;
    }
    if (cell.state.residents.get(ref.name)?.phase !== "running" && !this.permitted(ref.name)) {
      const reply = await this.permit(who, ref.name);
      if (!cell.state.residents.has(ref.name)) return { kind: "failed", message: `${ref.name} is gone.` };
      if (reply === "unanswered") return { kind: "failed", message: NO_PERMIT };
      if (reply !== "granted") {
        cell.state = unlined(cell.state, ref.name);
        this.save(cell);
        return { kind: "paused", ...reply };
      }
    }
    const now = Date.now();
    const asleepSince = cell.state.residents.get(ref.name)!.since;
    const { state, admission } = admit(cell.state, ref.name, why, warm, this.config.sleep, this.share(cell), now);
    cell.state = state;
    if (admission.kind === "go") {
      this.awakeFrom.set(ref.name, now);
      this.leases.set(ref.name, now + HOLD_MS);
    }
    if (admission.kind === "wait") this.giveBack(cell, ref.name);
    this.save(cell);
    const body = doorbellBody(warm);
    try {
      if (admission.kind === "already") {
        await this.provider(cell).wake(ref, body);
        return { kind: "awake", generation: state.residents.get(ref.name)!.generation };
      }
      if (admission.kind === "wait") return this.queued(cell, who.account, admission.ahead, admission.behind);
      if (admission.evict) await this.evict(cell, admission.evict);
      const p = this.provider(cell);
      const rangAt = Date.now();
      const woke = await this.rouse(cell, ref, body);
      if ("full" in woke) {
        cell.state = refused(cell.state, ref.name, why, warm, Date.now());
        this.leases.delete(ref.name);
        this.awakeFrom.delete(ref.name);
        this.giveBack(cell, ref.name);
        await p.keepAwake(ref, null).catch(() => {});
        this.save(cell);
        await this.reconcileCell(cell, Date.now(), true);
        const ahead = cell.state.waiting.findIndex((w) => w.machine === ref.name);
        return ahead >= 0 ? this.queued(cell, who.account, ahead, "cell") : { kind: "waking", generation: cell.state.residents.get(ref.name)!.generation };
      }
      const ms = Date.now() - rangAt;
      cell.state = woken(cell.state, ref.name, ms, now - asleepSince);
      this.save(cell);
      console.log(JSON.stringify({ event: "pool.woke", machine: ref.name, ms }));
      return { kind: "waking", generation: admission.generation };
    } catch (error) {
      console.log(JSON.stringify({ event: "pool.wake_failed", machine: ref.name, message: (error as Error).message }));
      return { kind: "failed", message: "The bot's machine did not answer. It will be tried again." };
    } finally {
      this.ctx.waitUntil(this.sleepPass(cell).then(() => this.schedule()));
    }
  }

  /** Work the bot was woken for was dropped while it still waited in line. */
  async cancelWake(who: Identity, name: string): Promise<void> {
    const ref = await this.ownedMachine(who, name);
    const cell = ref && this.cells.get(key(ref.provider, ref.cell));
    if (!cell || !cell.state.waiting.some((w) => w.machine === name && w.why !== "create")) return;
    cell.state = unlined(cell.state, name);
    this.sql.exec("DELETE FROM waiting WHERE machine = ?", name);
  }

  /** Reads again the running limit of each open cell (of `providerId`, or of any) that takes no bots, unless it was
   * read in the last minute: a sleeping cell reconciles rarely, and a limit the provider raised meanwhile must not
   * leave it out of stock. */
  private async readLimits(providerId: ProviderId | null): Promise<void> {
    const now = Date.now();
    for (const cell of this.cells.values()) {
      if (cell.state.settings.state !== "open" || (providerId !== null && cell.provider !== providerId)) continue;
      if (cell.state.providerLimit !== undefined && (botSlots(cell.state) > 0 || now - cell.reconciledAt < LIMIT_RECHECK_MS)) continue;
      await this.reconcileCell(cell, now, true).catch((error: unknown) => console.log(JSON.stringify({ event: "pool.limit_unread", cell: cell.cell, message: String(error) })));
    }
  }

  /** A wake held in line, saying whether it waits for its account's share or for the cell. */
  private queued(cell: Cell, account: AccountId, ahead: number, behind: "account" | "cell"): Extract<WakeAnswer, { kind: "queued" }> {
    if (behind === "cell") return { kind: "queued", ahead, behind };
    return { kind: "queued", ahead, behind, share: Math.min(perAccount(this.config, cell.provider), this.running.get(account) ?? Infinity) };
  }

  /** How many of an account's bots may run in the cell at once: what its plan runs, less those awake in other cells,
   * up to the provider's own number. */
  private share(cell: Cell): ShareOf {
    const most = perAccount(this.config, cell.provider);
    return (account) => {
      const running = this.running.get(account) ?? null;
      if (running === null) return most;
      const elsewhere = [...this.cells.values()].reduce((sum, c) => (c === cell ? sum : sum + accountAwake(c.state, account)), 0);
      return Math.min(most, Math.max(0, running - elsewhere));
    };
  }

  private learnShare(account: AccountId, running: number | null): void {
    if (this.running.get(account) === running) return;
    this.running.set(account, running);
    this.sql.exec("INSERT INTO shares (account, running) VALUES (?, ?) ON CONFLICT (account) DO UPDATE SET running = excluded.running", account, running);
  }

  /** The account's plan changed. On a plan that runs more at once its waiting bots start; on one that runs fewer, those
   * at work finish first. */
  async setShare(account: AccountId, running: number | null): Promise<void> {
    this.learnShare(account, running);
    this.ctx.waitUntil(this.advance().then(() => this.schedule()));
  }

  /** Starts every wake that can now leave its line. An account's share counts its bots in every cell, so a slot given
   * up in one may let a wake out of another's line. */
  private async advance(): Promise<void> {
    for (const cell of this.cells.values()) {
      if (!cell.state.waiting.length) continue;
      const { state, admitted } = advanced(cell.state, this.share(cell), Date.now());
      cell.state = state;
      this.save(cell);
      for (const a of admitted) await this.started(cell, a);
    }
  }

  /** Each cell as placement sees it for `account` (null: for no account in particular, as the admin page does). */
  private loads(account: AccountId | null): CellLoad[] {
    const now = Date.now();
    return [...this.cells.values()].map((c) => {
      const residents = [...c.state.residents.values()];
      return {
        provider: c.provider,
        cell: c.cell,
        settings: c.state.settings,
        slots: botSlots(c.state),
        free: Math.max(0, room(c.state)),
        bots: residents.filter((r) => r.owner !== null).length,
        accountBots: account === null ? 0 : residents.filter((r) => r.owner?.account === account).length,
        spares: residents.filter((r) => r.owner === null).length,
        running: occupied(c.state),
        runningLimit: runningLimit(c.state),
        waiting: waitingForCell(c.state, this.share(c)),
        stillSlow: residents.filter((r) => stillSlow(r, this.config.sleep, now)).length,
      };
    });
  }

  /** Where a new bot's machine goes: a spare claimed in the chosen cell, else a fork named `preferred` (or a fresh name
   * beside it when another machine has it), of the provider the account chose. It takes no running slot. Answered before
   * its box starts, so the Desk records the machine's name before the box can say hello. Idempotent on `who`. `bots`:
   * how many the account's plan allows. */
  async placeMachine(who: Identity, preferred: MachineName, providerId: ProviderId = SPRITES, bots: number | null = null): Promise<Placed> {
    this.founderCell();
    await this.readLimits(providerId);
    for (const c of this.cells.values()) {
      for (const r of c.state.residents.values()) {
        if (r.owner?.account !== who.account || r.owner.bot !== who.bot) continue;
        return this.forking(r.machine) ? { error: "The machine is still being created." } : { machine: this.refs.get(r.machine)! };
      }
    }
    const botLimit = this.fullAt(who.account, bots);
    if (botLimit !== null) return { error: noMoreBots(botLimit) };
    const chosen = place(this.loads(who.account).filter((l) => l.provider === providerId));
    if (chosen === null) return { error: `${providerName(providerId)} is out of stock right now, so this bot cannot be made there.`, code: OUT_OF_STOCK };
    const cell = this.cells.get(key(chosen.provider, chosen.cell))!;
    const spare = [...cell.state.residents.values()].find((r) => r.owner === null && r.phase === "asleep");
    if (spare) {
      cell.state = { ...cell.state, residents: new Map(cell.state.residents).set(spare.machine, { ...spare, owner: { account: who.account, bot: who.bot }, since: Date.now() }) };
      this.save(cell);
      await this.schedule();
      return { machine: this.refs.get(spare.machine)! };
    }
    let name = this.refs.has(preferred) ? renamed(preferred) : preferred;
    for (let tries = 1; ; tries++) {
      const forked = await this.fork(cell, who, name);
      if (!(forked instanceof MachineNameTaken)) return forked;
      if (tries === NAME_TRIES) return { error: `Could not make its machine: ${forked.message}` };
      name = renamed(preferred);
    }
  }

  /** Forks `name` for `who`, its claim recorded first and dropped again if the fork fails. */
  private async fork(cell: Cell, who: Identity, name: MachineName): Promise<Placed | MachineNameTaken> {
    const origin = cell.provider === SPRITES ? spriteUrl(cell.cell, name) : null;
    if (origin === null) return { error: `${name} cannot name a machine in ${cell.cell}.` };
    const ref: MachineRef = { provider: cell.provider, cell: cell.cell, name, origin };
    const resident = newResident(name, { account: who.account, bot: who.bot }, Date.now());
    cell.state = { ...cell.state, residents: new Map(cell.state.residents).set(name, resident) };
    this.sql.exec("INSERT INTO pending_forks VALUES (?)", name);
    this.refs.set(name, ref);
    this.save(cell);
    try {
      await this.provider(cell).create(cell.cell, name);
    } catch (error) {
      const residents = new Map(cell.state.residents);
      residents.delete(name);
      cell.state = { ...cell.state, residents };
      this.refs.delete(name);
      this.sql.exec("DELETE FROM residents WHERE machine = ?", name);
      return error instanceof MachineNameTaken ? error : { error: `Could not make its machine: ${(error as Error).message}` };
    } finally {
      this.sql.exec("DELETE FROM pending_forks WHERE machine = ?", name);
    }
    await this.schedule();
    return { machine: ref };
  }

  /** A placed machine's first start: compute time and a slot as for any wake, then the bot token and its box, which
   * says hello to its Desk once it runs. The token reaches only the machine. */
  async makeMachine(who: Identity, ref: MachineRef, spec: MachineSpec, token: string, start: BoxStart): Promise<MadeMachine> {
    const cell = this.cells.get(key(ref.provider, ref.cell));
    const owned = () => {
      const owner = cell?.state.residents.get(ref.name)?.owner;
      return owner?.account === who.account && owner.bot === who.bot;
    };
    const notOwned = { error: "provider", message: `${ref.name} is not this bot's machine.` } as const;
    if (!cell || !owned()) return notOwned;
    const startLater = () => this.sql.exec("INSERT OR REPLACE INTO pending_starts VALUES (?, ?)", ref.name, JSON.stringify(spec));
    if (!this.permitted(ref.name)) {
      const reply = await this.permit(who, ref.name);
      if (!owned()) return notOwned;
      if (reply === "unanswered") return { error: "provider", message: NO_PERMIT };
      if (reply !== "granted") {
        startLater();
        return { kind: "paused", ...reply };
      }
    }
    const now = Date.now();
    const { state, admission } = admit(cell.state, ref.name, "create", spec.warm, this.config.sleep, this.share(cell), now);
    cell.state = state;
    const held = this.leases.has(ref.name);
    if (admission.kind === "go") this.awakeFrom.set(ref.name, now);
    if (admission.kind === "wait") this.giveBack(cell, ref.name);
    else this.leases.set(ref.name, Math.max(this.leases.get(ref.name) ?? 0, now + HOLD_MS));
    this.save(cell);
    if (admission.kind === "wait") {
      startLater();
      return { ...this.queued(cell, who.account, admission.ahead, admission.behind), kind: "waiting" };
    }
    this.sql.exec("DELETE FROM pending_starts WHERE machine = ?", ref.name);
    const p = this.provider(cell);
    try {
      if (admission.kind === "go" && admission.evict) await this.evict(cell, admission.evict);
      if (!held) await p.keepAwake(ref, now + HOLD_MS);
      const done = await p.exec(ref, start.argv, { ...start.env, BOT_TOKEN: token }, start.timeoutMs);
      if (done.exit !== 0) return { error: "provider", message: `Starting its box exited ${done.exit}: ${(done.stderr || done.stdout).trim().slice(-300)}` };
    } catch (error) {
      return { error: "provider", message: (error as Error).message };
    } finally {
      await this.schedule();
    }
    return { kind: "made", machine: ref, generation: cell.state.residents.get(ref.name)!.generation };
  }

  /** Forks, boots once, and suspends the spares each open cell keeps, so a new bot there skips the fork and cold boot. */
  private async makeSpares(): Promise<void> {
    for (const load of this.loads(null)) {
      const cell = this.cells.get(key(load.provider, load.cell))!;
      for (let i = sparesToMake(load); i > 0; i--) {
        const name = `spare-${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
        const origin = cell.provider === SPRITES ? spriteUrl(cell.cell, name) : null;
        if (origin === null) return;
        const ref: MachineRef = { provider: cell.provider, cell: cell.cell, name, origin };
        const p = this.provider(cell);
        await p.create(cell.cell, name);
        const now = Date.now();
        cell.state = { ...cell.state, residents: new Map(cell.state.residents).set(name, newResident(name, null, now)) };
        this.refs.set(name, ref);
        const { state, admission } = admit(cell.state, name, "create", null, this.config.sleep, this.share(cell), now);
        if (admission.kind !== "go" || admission.evict) {
          this.save(cell);
          continue;
        }
        cell.state = state;
        this.save(cell);
        await p.exec(ref, ["true"], {}, 60_000);
        cell.state = { ...cell.state, residents: new Map(cell.state.residents).set(name, { ...cell.state.residents.get(name)!, phase: "suspending" }) };
        await this.suspendOne(cell, name);
      }
    }
  }

  /** The Desk's facts about a bot: the pool decides its standing and sets the lease to match. */
  async report(who: Identity, ref: MachineRef, report: LivenessReport): Promise<Hold> {
    const found = this.adopt(who, ref);
    if ("refused" in found) return { generation: report.generation, held: false };
    const { cell } = found;
    if (cell.reconciledAt === 0) await this.reconcileCell(cell, Date.now(), true).catch(() => {});
    const now = Date.now();
    const before = cell.state.residents.get(ref.name)!;
    const applied = reported(cell.state, ref.name, report, now);
    const resident = applied.state.residents.get(ref.name)!;
    if (applied.dropped) return { generation: resident.generation, held: this.leases.has(ref.name) };
    cell.state = applied.state;
    if (!this.awakeFrom.has(ref.name)) this.awakeFrom.set(ref.name, now);
    const held = keepsAwake(resident, this.config.sleep, this.updating(), now);
    if (held) this.ctx.waitUntil(this.renewLeases(cell, now).then(() => this.schedule()));
    else if (this.leases.delete(ref.name)) this.ctx.waitUntil(this.provider(cell).keepAwake(ref, null).catch(leaseFailed(ref.name)));
    this.save(cell);
    const usage = this.trackUse(before, resident, now);
    if (!held || cell.state.waiting.length) this.ctx.waitUntil(this.sleepPass(cell).then(() => this.schedule()));
    await Promise.all([usage, this.schedule()]);
    return { generation: resident.generation, held };
  }

  /** Its Desk heard from a machine that it had let sleep. */
  async machineAwake(who: Identity, name: string): Promise<void> {
    const ref = await this.ownedMachine(who, name);
    const cell = ref && this.cells.get(key(ref.provider, ref.cell));
    if (cell) await this.foundAwake(cell, name);
  }

  /** A machine gave a sign of life: unless the pool knows who uses it, what the provider lists tells since when it runs. */
  private async foundAwake(cell: Cell, machine: MachineName): Promise<void> {
    const { phase, awakeFor } = cell.state.residents.get(machine) ?? {};
    const unused = awakeFor === "visitor" || awakeFor === "pool";
    if (phase !== "asleep" && !(phase === "running" && unused)) return;
    await this.reconcileCell(cell, Date.now(), true);
    await this.schedule();
  }

  /** Retire a cell (`draining`): it takes no new bots or spares, its spares are destroyed, and it is `retired` once its
   * last bot leaves. `open` undoes either. The last cell taking new bots cannot be retired. */
  async setCellState(providerId: ProviderId, cellId: CellId, state: "open" | "draining"): Promise<{ ok: true } | { error: string }> {
    this.founderCell();
    const cell = this.cells.get(key(providerId, cellId));
    if (!cell) return { error: "There is no such cell." };
    if (cell.state.settings.state === state) return { ok: true };
    if (state === "draining" && ![...this.cells.values()].some((c) => c !== cell && c.state.settings.state === "open")) {
      return { error: "This is the only cell taking new bots. Register another before retiring it." };
    }
    this.setCellSettings(cell, { ...cell.state.settings, state });
    if (state === "draining") {
      for (const spare of [...cell.state.residents.values()].filter((r) => r.owner === null)) {
        const ref = this.refs.get(spare.machine)!;
        await this.provider(cell).destroy(ref).catch((error: unknown) => console.log(JSON.stringify({ event: "pool.spare_destroy_failed", machine: ref.name, message: String(error) })));
        await this.leave(ref);
      }
      this.retireIfEmpty(cell);
    }
    await this.schedule();
    return { ok: true };
  }

  private setCellSettings(cell: Cell, settings: CellSettings): void {
    cell.state = { ...cell.state, settings };
    this.sql.exec("UPDATE cells SET settings = ? WHERE provider = ? AND cell = ?", JSON.stringify(settings), cell.provider, cell.cell);
  }

  private retireIfEmpty(cell: Cell): void {
    if (cell.state.settings.state === "draining" && cell.state.residents.size === 0) this.setCellSettings(cell, { ...cell.state.settings, state: "retired" });
  }

  /** The bot is gone: its row and line entry dropped, its open stretch ended. */
  async leave(ref: MachineRef): Promise<void> {
    const cell = this.cells.get(key(ref.provider, ref.cell));
    const resident = cell?.state.residents.get(ref.name);
    if (!cell || !resident) return;
    await this.endStretch(resident, Date.now());
    cell.state = left(cell.state, ref.name);
    if (resident.owner) {
      this.sql.exec("INSERT OR REPLACE INTO gone (machine, provider, cell, account, bot, at) VALUES (?, ?, ?, ?, ?, ?)", ref.name, ref.provider, ref.cell, resident.owner.account, resident.owner.bot, Date.now());
    }
    this.sql.exec("DELETE FROM runtime_reports WHERE machine = ?", ref.name);
    this.sql.exec("DELETE FROM residents WHERE machine = ?", ref.name);
    this.sql.exec("DELETE FROM waiting WHERE machine = ?", ref.name);
    this.sql.exec("DELETE FROM pending_starts WHERE machine = ?", ref.name);
    this.refs.delete(ref.name);
    this.leases.delete(ref.name);
    this.save(cell);
    this.retireIfEmpty(cell);
    await this.advance();
    await this.schedule();
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    await this.flush([...this.endDue(now), ...this.sql.exec<PendingWork>("SELECT * FROM pending_work WHERE retryAt <= ?", now).toArray()]);
    await Promise.all([...this.cells.values()].map(async (cell) => {
      try {
        const visitsEnd = [...cell.state.residents.values()].some((r) => r.phase === "running" && r.awakeFor === "visitor" && visitsOver(r, now));
        await this.reconcileCell(cell, now, visitsEnd);
        await this.renewLeases(cell, now);
        await this.renewPermits(cell, now);
        await this.sleepPass(cell);
        this.ctx.waitUntil(this.movePass(cell).then(() => this.schedule()));
      } catch (error) {
        console.log(JSON.stringify({ event: "pool.alarm_failed", cell: cell.cell, message: (error as Error).message }));
      }
    }));
    for (const cell of this.cells.values()) {
      if (this.costDue(cell)) this.ctx.waitUntil(this.costPass(cell).then(() => this.schedule()));
      if ((this.looksAt(cell) ?? Infinity) <= Date.now()) this.ctx.waitUntil(this.lookPass(cell).then(() => this.schedule()));
    }
    if (Date.now() >= this.sparesRetryAt) {
      await this.makeSpares().catch((error: unknown) => {
        this.sparesRetryAt = Date.now() + SPARE_RETRY_MS;
        console.log(JSON.stringify({ event: "pool.spare_failed", message: String(error) }));
      });
    }
    await this.schedule();
  }

  private sink(): MachineSink | null {
    return (this.env.NOTICES as unknown as MachineSink | undefined) ?? null;
  }

  /** Confirm at the owning Desk that a bot is still idle, fencing it there unless it is `busy`. Its machine gets ready
   * for the next wake even while someone waits for its slot: that takes 3 seconds, and going without costs its own
   * person 5 or more. */
  private async confirmIdle(resident: Resident): Promise<IdleAnswer> {
    if (!resident.owner) return "fenced";
    const sink = this.sink();
    if (!sink?.confirmIdle) return "busy";
    try {
      return await sink.confirmIdle(resident.owner.account, resident.owner.bot, resident.generation);
    } catch {
      return "busy";
    }
  }

  /** Release, suspend, and hand the freed slot to the head of the line. */
  private async suspendOne(cell: Cell, machine: MachineName): Promise<void> {
    const ref = this.refs.get(machine)!;
    const p = this.provider(cell);
    if (this.leases.delete(machine)) await p.keepAwake(ref, null).catch(() => {});
    await p.suspend(ref);
    const resident = cell.state.residents.get(machine)!;
    await this.endStretch(resident, Date.now());
    cell.state = suspended(cell.state, machine, Date.now());
    this.save(cell);
    await this.advance();
  }

  /** An eviction chosen by `admit`: the victim's slot is already promised, so a busy answer only logs. */
  private async evict(cell: Cell, machine: MachineName): Promise<void> {
    if ((await this.confirmIdle(cell.state.residents.get(machine)!)) === "busy") {
      console.log(JSON.stringify({ event: "pool.evict_busy", machine }));
      return;
    }
    await this.suspendOne(cell, machine);
  }

  /** Every bot `toSuspend` names, each confirmed idle at its Desk first. All at once, as each takes seconds. */
  private async sleepPass(cell: Cell): Promise<void> {
    const now = Date.now();
    const silent = mute(cell.state, now);
    const idle = toSuspend(cell.state, this.config.sleep, this.config.pool.freeSlotMargin, this.share(cell), now, this.updating());
    const due = [...silent, ...idle].filter((m) => !this.fallingAsleep.has(m) && !this.wakingUp.has(m) && (this.sleepAgainAt.get(m) ?? 0) <= now);
    await Promise.all(due.map(async (machine) => {
      this.fallingAsleep.add(machine);
      await this.sleep(cell, machine, silent.includes(machine)).finally(() => this.fallingAsleep.delete(machine));
    }));
  }

  /** Its Desk is not asked about a `silent` one, as it may wait for good for work that the box had taken. */
  private async sleep(cell: Cell, machine: MachineName, silent: boolean): Promise<void> {
    const resident = cell.state.residents.get(machine)!;
    if (silent) console.log(JSON.stringify({ event: "pool.silent", machine }));
    const answer = silent ? "fenced" : await this.confirmIdle(resident);
    if (cell.state.residents.get(machine) !== resident) return;
    if (answer === "busy") this.sleepAgainAt.set(machine, Date.now() + SLEEP_RETRY_MS);
    const next: Resident = answer === "busy" ? { ...resident, idleSince: Date.now() } : { ...suspending(resident, Date.now()), restartable: answer === "restartable" };
    cell.state = { ...cell.state, residents: new Map(cell.state.residents).set(machine, next) };
    this.save(cell);
    if (answer === "busy") return;
    try {
      await this.suspendOne(cell, machine);
    } catch (error) {
      if (cell.state.residents.get(machine) === next) {
        cell.state = { ...cell.state, residents: new Map(cell.state.residents).set(machine, { ...resident, idleSince: Date.now() }) };
        this.sleepAgainAt.set(machine, Date.now() + SLEEP_RETRY_MS);
        this.save(cell);
      }
      console.log(JSON.stringify({ event: "pool.suspend_failed", machine, message: (error as Error).message }));
    }
  }

  private costDue(cell: Cell): boolean {
    return Date.now() >= cell.costAt && this.stillCosts(cell);
  }

  /** Records what the cell's machines cost in its next hour. Never awaited, so nothing a bot does waits for it. */
  private async costPass(cell: Cell): Promise<void> {
    const hour = cell.costHour;
    cell.costAt = Date.now() + COST_RETRY_MS;
    try {
      await this.recordHour(cell, hour);
      cell.costHour = hour + HOUR_MS;
      cell.costAt = cell.costHour + HOUR_MS + COST_SETTLES_MS;
    } catch (error) {
      console.log(JSON.stringify({ event: "pool.costs_failed", cell: cell.cell, hour: new Date(hour).toISOString(), message: String(error) }));
    }
  }

  /** The hour counts as recorded only once every account has its part, so one that failed is read again whole. */
  private async recordHour(cell: Cell, hour: number): Promise<void> {
    const machines = await this.provider(cell).costs(cell.cell, hour, hour + HOUR_MS);
    const { byAccount, unowned } = this.byAccount(cell, machines);
    for (const [account, costs] of byAccount) await ledger(this.env, account).recordCosts(hour, costs);
    const usd = { owned: totalUsd([...byAccount.values()].flat().flatMap((m) => m.minutes)), unowned: totalUsd(unowned) };
    this.sql.exec("INSERT OR REPLACE INTO cost_hours (provider, cell, hour_ms, unowned_usd) VALUES (?, ?, ?, ?)", cell.provider, cell.cell, hour, usd.unowned);
    console.log(JSON.stringify({ event: "pool.costs_recorded", cell: cell.cell, hour: new Date(hour).toISOString(), machines: machines.size, owned_usd: usd.owned, unowned_usd: usd.unowned }));
  }

  /** What the machines of each account cost, and those with no bot. */
  private byAccount(cell: Cell, machines: ReadonlyMap<MachineName, MinuteCost[]>): { byAccount: Map<AccountId, MachineCosts[]>; unowned: MinuteCost[] } {
    const byAccount = new Map<AccountId, MachineCosts[]>();
    const unowned: MinuteCost[] = [];
    for (const [machine, minutes] of machines) {
      const owner = cell.state.residents.get(machine)?.owner ?? this.lastOwner(machine);
      if (!owner) unowned.push(...minutes);
      else byAccount.set(owner.account, [...(byAccount.get(owner.account) ?? []), { bot: owner.bot, upSince: this.awakeFrom.get(machine) ?? null, minutes }]);
    }
    return { byAccount, unowned };
  }

  /** When to look at what the cell's machines cost lately: while one runs, and once after the last fell asleep. */
  private looksAt(cell: Cell): number | null {
    const ran = [...cell.state.residents.values()].filter((r) => r.owner !== null && r.generation > 0);
    if (ran.some((r) => r.phase !== "asleep")) return cell.lookAt;
    const sleptAt = Math.max(0, ...ran.map((r) => r.since));
    return sleptAt > cell.lookedTo ? Math.max(cell.lookAt, sleptAt + LOOK_BEHIND_MS + MINUTE_MS) : null;
  }

  /** Tells each account what its machines that ran cost lately, before that is final, and stops those of an account
   * whose time is used up by that. Never awaited, like `costPass`. */
  private async lookPass(cell: Cell): Promise<void> {
    const now = Date.now();
    cell.lookAt = now + LOOK_EVERY_MS;
    const to = Math.floor((now - LOOK_BEHIND_MS) / MINUTE_MS) * MINUTE_MS;
    const from = hourOf(Math.max(cell.lookedTo - LOOK_AGAIN_MS, to - HOUR_MS));
    const failed = (error: unknown) => console.log(JSON.stringify({ event: "pool.look_failed", cell: cell.cell, message: String(error) }));
    try {
      const machines = await this.provider(cell).costs(cell.cell, from, to);
      cell.lookedTo = to;
      const ran = new Map([...machines].filter(([, minutes]) => minutes.some((m) => m.memory > 0)));
      await Promise.all([...this.byAccount(cell, ran).byAccount].map(([account, costs]) => this.watch(account, costs).catch(failed)));
    } catch (error) {
      failed(error);
    }
  }

  private async watch(account: AccountId, costs: readonly MachineCosts[]): Promise<void> {
    const running = () => [...this.cells.values()].flatMap((cell) =>
      [...cell.state.residents.values()]
        .filter((r) => r.owner?.account === account && r.phase === "running" && this.permits.has(r.machine))
        .map((r) => ({ cell, r, alone: { bot: r.owner!.bot, since: this.aloneSince(r), ...(r.report?.aloneMs !== undefined && { limitMs: r.report.aloneMs }) } })));
    const asked = running();
    const { refusal, alone, fast } = await ledger(this.env, account).watch(account, costs, asked.map((a) => a.alone), Date.now());
    await Promise.all(running().map(async ({ cell, r, alone: { bot, since } }) => {
      if (refusal) return this.pause(cell, r, refusal);
      const over = alone.find((a) => a.bot === bot);
      if (over && asked.some((a) => a.alone.bot === bot && a.alone.since === since)) return this.pause(cell, r, aloneTooLong(over.limitMs));
      const uses = fast.find((f) => f.bot === bot);
      if (uses) await this.sink()?.usesFast?.(account, bot, uses.pace).catch(() => {});
    }));
  }

  /** Since when a machine has been up in one go with nobody there. */
  private aloneSince(r: Resident): number {
    return Math.max(this.awakeFrom.get(r.machine) ?? r.since, r.report?.interactedAt ?? 0);
  }

  private lastOwner(machine: MachineName): Identity | null {
    const gone = this.sql.exec<{ account: string; bot: string }>("SELECT account, bot FROM gone WHERE machine = ?", machine).toArray()[0];
    return gone ? { account: gone.account as AccountId, bot: gone.bot as BotId } : null;
  }

  /** A retired cell is read until the last hours of the bots that left it are recorded. */
  private stillCosts(cell: Cell): boolean {
    return cell.state.settings.state !== "retired"
      || this.sql.exec("SELECT 1 FROM gone WHERE provider = ? AND cell = ? AND at >= ? LIMIT 1", cell.provider, cell.cell, cell.costHour).toArray().length > 0;
  }

  /** The span whose costs every account has, and what machines with no bot cost in the part of it from `from` to `to`. */
  async recordedCosts(from: number, to: number): Promise<(Span & { unownedUsd: number }) | null> {
    const { first, last } = this.sql.exec<{ first: number | null; last: number }>("SELECT MIN(hour_ms) AS first, MAX(hour_ms) AS last FROM cost_hours").one();
    if (first === null) return null;
    const next = [...this.cells.values()].filter((cell) => this.stillCosts(cell)).map((cell) => cell.costHour);
    const end = Math.min(last + HOUR_MS, ...next);
    const { usd } = this.sql.exec<{ usd: number }>("SELECT COALESCE(SUM(unowned_usd), 0) AS usd FROM cost_hours WHERE hour_ms >= ? AND hour_ms < ?", from, Math.min(to, end)).one();
    return { start: first, end, unownedUsd: usd };
  }

  /** Moves the bot that is due off its slow host, one at a time in the whole pool. */
  private async movePass(cell: Cell): Promise<void> {
    if (this.moving) return;
    const machine = toMove(cell.state, this.config.sleep, this.config.pool.freeSlotMargin, Date.now());
    if (machine === null) return;
    this.moving = true;
    await this.move(cell, machine).finally(() => (this.moving = false));
  }

  /** Only the disk goes along: the box starts anew there, and with nothing to do the bot soon sleeps again. Its account
   * pays for none of it. */
  private async move(cell: Cell, machine: MachineName): Promise<void> {
    const resident = cell.state.residents.get(machine)!;
    const reply = await this.permit(resident.owner!, machine);
    if (cell.state.residents.get(machine) !== resident) return;
    const startedAt = Date.now();
    cell.state = startMove(cell.state, machine, startedAt);
    this.save(cell);
    const stopped = reply === "granted" && (await this.provider(cell).stop(this.refs.get(machine)!, resident.since).catch((error: unknown) => {
      console.log(JSON.stringify({ event: "pool.move_failed", machine, message: String(error) }));
      return false;
    }));
    if (stopped) cell.state = moved(cell.state, machine, Date.now());
    cell.state = suspended(cell.state, machine, Date.now());
    this.save(cell);
    await this.advance();
    if (stopped && cell.state.residents.has(machine)) {
      const { state, admission } = admit(cell.state, machine, "move", null, this.config.sleep, this.share(cell), Date.now());
      if (admission.kind === "go" && !admission.evict) {
        cell.state = state;
        await this.started(cell, { machine, generation: admission.generation, why: "move", warm: null });
      }
    }
    this.giveBack(cell, machine);
    if (!stopped) return;
    console.log(JSON.stringify({ event: "pool.moved", machine, wakes: resident.host.wakes, ms: Date.now() - startedAt }));
  }

  /** Rings a machine and holds it awake, at once: either starts it. One still falling asleep refuses the lease but keeps
   * the doorbell until it can wake, so it is held once it runs. */
  private async rouse(cell: Cell, ref: MachineRef, body: string): Promise<{ woke: true } | CellFull> {
    this.wakingUp.add(ref.name);
    let held = this.hold(cell, ref);
    try {
      const woke = await this.provider(cell).wake(ref, body);
      if (!(await held) && "woke" in woke) held = this.hold(cell, ref);
      return woke;
    } finally {
      await held;
      this.wakingUp.delete(ref.name);
      cell.state = awake(cell.state, ref.name, Date.now());
    }
  }

  /** A machine admitted from the line: hold it, ring it, and tell its Desk, at once, as the Desk turns away a box that
   * says hello while its wake still waits, and one can before its doorbell answers. It held no compute time while it
   * waited, so it asks for some first. */
  private async started(cell: Cell, admitted: Admitted): Promise<void> {
    const { machine, generation, why, warm } = admitted;
    const ref = this.refs.get(machine)!;
    const resident = cell.state.residents.get(machine)!;
    if (resident.owner && !this.permitted(machine)) {
      const reply = await this.permit(resident.owner, machine);
      const current = cell.state.residents.get(machine);
      if (current?.phase !== "waking" || current.generation !== generation) return;
      if (reply !== "granted") return this.heldBack(cell, admitted, reply);
    }
    const now = Date.now();
    this.awakeFrom.set(machine, now);
    this.leases.set(machine, now + HOLD_MS);
    this.save(cell);
    const p = this.provider(cell);
    if (why === "create") {
      await p.keepAwake(ref, now + HOLD_MS).catch(() => {});
      if (resident.owner) await this.tell(resident.owner, { kind: "admitted", generation, why });
      return;
    }
    const told = resident.owner && this.tell(resident.owner, { kind: "admitted", generation });
    const woke = await this.rouse(cell, ref, doorbellBody(warm)).catch((error: unknown) => {
      console.log(JSON.stringify({ event: "pool.doorbell_failed", machine, message: String(error) }));
      return { woke: true as const };
    });
    await told;
    if ("full" in woke) {
      cell.state = refused(cell.state, machine, why, warm, Date.now());
      this.leases.delete(machine);
      this.awakeFrom.delete(machine);
      this.giveBack(cell, machine);
      await p.keepAwake(ref, null).catch(() => {});
    }
    this.save(cell);
  }

  /** The turn came of a bot that may not run: its slot goes on to the next in line. Refused, it leaves the line and its
   * Desk hears why; unanswered, it keeps its place for the next try. */
  private async heldBack(cell: Cell, { machine, why, warm }: Admitted, reply: Exclude<PermitReply, "granted">): Promise<void> {
    if (reply === "unanswered") {
      cell.state = refused(cell.state, machine, why, warm, Date.now());
      this.save(cell);
      return;
    }
    cell.state = suspended(cell.state, machine, Date.now());
    this.save(cell);
    await this.tell(cell.state.residents.get(machine)!.owner!, { kind: "paused", ...reply });
    await this.advance();
  }

  private async tell({ account, bot }: Identity, state: Parameters<MachineSink["machineState"]>[2]): Promise<void> {
    await this.sink()?.machineState?.(account, bot, state).catch(() => {});
  }

  private async reconcileCell(cell: Cell, now: number, force: boolean): Promise<void> {
    if (!force && now - cell.reconciledAt < reconcileEveryMs(cell.state)) return;
    const occupancy = await this.provider(cell).occupancy(cell.cell);
    const done = reconcile(cell.state, occupancy, now, cell.reconciledAt);
    cell.reconciledAt = now;
    cell.state = done.state;
    if (cell.state.providerLimit !== undefined) this.sql.exec("UPDATE cells SET provider_limit = ? WHERE provider = ? AND cell = ?", cell.state.providerLimit, cell.provider, cell.cell);
    const ended = done.ended.map(({ machine, generation, at }) => {
      this.leases.delete(machine);
      return this.endStretch({ ...cell.state.residents.get(machine)!, generation }, at);
    });
    const up = [...cell.state.residents.values()].filter((r) => r.phase === "running");
    const found = up.filter((r) => !this.awakeFrom.has(r.machine));
    for (const r of found) this.awakeFrom.set(r.machine, r.awakeFor === "visitor" ? r.since : now);
    const visits = up.filter((r) => r.awakeFor === "visitor").map((r) => this.visit(cell, r, found.includes(r), occupancy.machines.get(r.machine)?.pages ?? []));
    await Promise.all([...ended, ...visits]);
    this.save(cell);
    await this.advance();
  }

  /** The account pays for a visit to a page of its bot from when that started the machine. Once visits are over, or no
   * time is left for them, the pages close and the machine sleeps, and a visit that finds one still open is free. */
  private async visit(cell: Cell, visited: Resident, begins: boolean, pages: readonly string[]): Promise<void> {
    const { machine, generation, owner, since } = visited;
    if (!owner) return;
    if (visitsOver(visited, Date.now())) return this.closePages(cell, visited, pages, "visits");
    if (!begins) return;
    const reply = await this.permit(owner, machine);
    const current = cell.state.residents.get(machine);
    if (current?.phase !== "running" || current.generation !== generation) return;
    if (reply === "granted") return this.flush(this.beginUse(current, 0, since));
    if (reply !== "unanswered") await this.closePages(cell, current, pages, "hours");
    await this.pause(cell, current, reply);
  }

  /** Its Desk hears of it once they all are closed. One that the provider leaves open is tried again at the next look. */
  private async closePages(cell: Cell, { machine, owner }: Resident, pages: readonly string[], why: PagesClosed): Promise<void> {
    if (!pages.length) return;
    try {
      await Promise.all(pages.map((page) => this.provider(cell).closePage(this.refs.get(machine)!, page)));
    } catch (error) {
      return console.log(JSON.stringify({ event: "pool.close_failed", machine, message: String(error) }));
    }
    console.log(JSON.stringify({ event: "pool.pages_closed", machine, why }));
    await this.sink()?.pagesClosed?.(owner!.account, owner!.bot, why).catch(() => {});
  }

  /** Sets the lease of every machine the pool keeps awake before it lapses, and again where the provider refused it. */
  private async renewLeases(cell: Cell, now: number): Promise<void> {
    const updating = this.updating();
    const due = [...cell.state.residents.values()].filter((r) => this.holds(r, updating, now) && (this.leases.get(r.machine) ?? 0) - now < RENEW_LEASE_MS);
    await Promise.all(due.map((r) => this.hold(cell, this.refs.get(r.machine)!)));
    this.save(cell);
  }

  private permitted(machine: MachineName): boolean {
    return (this.permits.get(machine)?.until ?? 0) > Date.now();
  }

  /** Whether its lease is the pool's to renew: one being woken gets it with that. */
  private holds(r: Resident, updating: Updating, now: number): boolean {
    return keepsAwake(r, this.config.sleep, updating, now) && !this.wakingUp.has(r.machine);
  }

  private async hold(cell: Cell, ref: MachineRef): Promise<boolean> {
    const until = Date.now() + HOLD_MS;
    this.leases.set(ref.name, until);
    const held = await this.provider(cell).keepAwake(ref, until).then(() => true, leaseFailed(ref.name));
    if (!held && this.leases.get(ref.name) === until) this.leases.delete(ref.name);
    return held;
  }

  /** Asks the account's Ledger for a window of compute time. No answer is no permit: without one nothing starts, and
   * what runs stops at the end of its last. */
  private async permit({ account, bot }: Identity, machine: MachineName): Promise<PermitReply> {
    for (let tries = 1; ; tries++) {
      try {
        const answer = await ledger(this.env, account).permit(account, bot, Date.now());
        if (!answer.ok) return { reason: answer.reason, message: answer.message, resetsAt: answer.resetsAt };
        if (answer.running !== undefined) this.learnShare(account, answer.running);
        this.permits.set(machine, { until: answer.until, askAt: answer.until - RENEW_BEFORE_MS });
        return "granted";
      } catch (error) {
        if (tries < PERMIT_TRIES) continue;
        console.log(JSON.stringify({ event: "pool.permit_failed", machine, message: String(error) }));
        return "unanswered";
      }
    }
  }

  /** A bot that sleeps on holds no compute time, so the account's others can have it. */
  private giveBack(cell: Cell, machine: MachineName): void {
    const resident = cell.state.residents.get(machine);
    const permit = this.permits.get(machine);
    if (!permit || !resident?.owner || resident.phase !== "asleep") return;
    this.permits.delete(machine);
    this.ctx.waitUntil(
      ledger(this.env, resident.owner.account)
        .releasePermit(resident.owner.bot, permit.until)
        .catch((error: unknown) => console.log(JSON.stringify({ event: "pool.release_failed", machine, message: String(error) }))),
    );
  }

  /** Asks for more compute time for each running bot whose permit is about to end, or that runs without one, and stops
   * one that gets none by the end of its last: the limit is the account's own, so it does not wait for idle. */
  private async renewPermits(cell: Cell, now: number): Promise<void> {
    for (const r of [...cell.state.residents.values()]) {
      const held = this.permits.get(r.machine);
      if (!r.owner || !(r.phase === "running" || (r.phase === "waking" && held)) || (held && held.askAt > now)) continue;
      const reply = await this.permit(r.owner, r.machine);
      if (reply === "granted") continue;
      const until = held?.until ?? now;
      const again = Date.now() + METER_RETRY_MS;
      this.permits.set(r.machine, { until, askAt: until > now ? Math.min(until, reply === "unanswered" ? again : until) : again });
      if (until > now) continue;
      await this.pause(cell, r, reply);
    }
    this.save(cell);
  }

  /** Stops a machine at once, whatever it does, and tells its Desk why. */
  private async pause(cell: Cell, { machine, owner }: Resident, reply: WhyStopped): Promise<void> {
    console.log(JSON.stringify({ event: "pool.paused", machine, reason: reply === "unanswered" ? reply : reply.reason }));
    try {
      await this.suspendOne(cell, machine);
    } catch (error) {
      console.log(JSON.stringify({ event: "pool.suspend_failed", machine, message: (error as Error).message }));
    }
    await this.tell(owner!, reply === "unanswered" ? { kind: "stopped" } : { kind: "paused", ...reply });
  }

  /** What a report changes of the time the account pays for. */
  private async trackUse(before: Resident, after: Resident, now: number): Promise<void> {
    const { machine, owner, generation, report } = after;
    if (!owner) return;
    const from = paidFrom(before, after, this.awakeFrom.get(machine) ?? now, now);
    const until = paidUntil(before, after, this.config.sleep, now);
    const ended = this.endDue(now);
    const begun = from === null ? [] : this.beginUse(after, report!.seq, from);
    this.sql.exec("UPDATE pending_work SET untilMs = ? WHERE machine = ? AND generation = ? AND toMs IS NULL", until, machine, generation);
    await this.flush([...ended, ...begun, ...this.endDue(now)]);
  }

  /** Has the account pay from then on, unless it already does. */
  private beginUse({ machine, owner, generation }: Resident, seq: number, from: number): PendingWork[] {
    return this.sql.exec<PendingWork>(
      `INSERT INTO pending_work (machine, account, bot, generation, seq, fromMs, retryAt) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING RETURNING *`,
      machine, owner!.account, owner!.bot, generation, seq, from, Date.now() + METER_RETRY_MS,
    ).toArray();
  }

  /** Ends the time each account pays for where that was due to end by now. */
  private endDue(now: number): PendingWork[] {
    const due = this.sql.exec<{ machine: string; generation: number }>("SELECT machine, generation FROM pending_work WHERE toMs IS NULL AND untilMs <= ?", now);
    return due.toArray().flatMap(({ machine, generation }) => this.endUse(machine, generation, now));
  }

  private endUse(machine: MachineName, generation: Generation, at: number): PendingWork[] {
    return this.sql.exec<PendingWork>(
      `UPDATE pending_work SET toMs = MAX(fromMs, MIN(?1, COALESCE(untilMs, ?1))), retryAt = ?2
       WHERE machine = ?3 AND generation = ?4 AND toMs IS NULL RETURNING *`,
      Math.min(at, this.permits.get(machine)?.until ?? at), Date.now() + METER_RETRY_MS, machine, generation,
    ).toArray();
  }

  private async flush(rows: readonly PendingWork[]): Promise<void> {
    await Promise.all(rows.map((row) => this.flushWork(row)));
  }

  private async flushWork({ machine, account, bot, generation, seq, fromMs, toMs }: PendingWork): Promise<void> {
    try {
      await ledger(this.env, account).recordWork({ bot, generation, seq, fromMs, toMs });
      if (toMs === null) {
        this.sql.exec("UPDATE pending_work SET retryAt = NULL WHERE machine = ? AND generation = ? AND seq = ? AND toMs IS NULL", machine, generation, seq);
      } else {
        this.sql.exec("DELETE FROM pending_work WHERE machine = ? AND generation = ? AND seq = ?", machine, generation, seq);
      }
    } catch (error) {
      this.sql.exec("UPDATE pending_work SET retryAt = ? WHERE machine = ? AND generation = ? AND seq = ?", Date.now() + METER_RETRY_MS, machine, generation, seq);
      console.log(JSON.stringify({ event: "pool.work_failed", machine, message: String(error) }));
    }
  }

  private async endStretch(resident: Resident, at: number): Promise<void> {
    const from = this.awakeFrom.get(resident.machine);
    this.awakeFrom.delete(resident.machine);
    this.sleepAgainAt.delete(resident.machine);
    const ended = this.endUse(resident.machine, resident.generation, at);
    this.permits.delete(resident.machine);
    await this.flush(ended);
    if (from === undefined || !resident.owner) return;
    await ledger(this.env, resident.owner.account)
      .observed(resident.owner.bot, resident.generation, from, at)
      .catch((error: unknown) => console.log(JSON.stringify({ event: "pool.meter_failed", machine: resident.machine, message: String(error) })));
  }

  /** The alarm at the next thing due: a reconcile, a lease renewal, a standing change, or an idle timeout. */
  private async schedule(): Promise<void> {
    const now = Date.now();
    const due: number[] = [];
    const retry = this.sql.exec<{ at: number | null }>("SELECT MIN(retryAt) AS at FROM pending_work").one().at;
    if (retry !== null) due.push(retry);
    const updating = this.updating();
    for (const cell of this.cells.values()) {
      if (cell.state.waiting.length || [...cell.state.residents.values()].some((r) => r.phase !== "asleep")) due.push(cell.reconciledAt + reconcileEveryMs(cell.state));
      for (const r of cell.state.residents.values()) {
        const moves = movesAt(r, this.config.sleep, now);
        if (moves !== null) due.push(Math.max(moves, now + MOVE_RETRY_MS));
        const again = this.sleepAgainAt.get(r.machine) ?? 0;
        const permit = this.permits.get(r.machine);
        const lease = this.leases.get(r.machine);
        if (this.holds(r, updating, now)) due.push(lease === undefined ? now + HOLD_AGAIN_MS : lease - RENEW_LEASE_MS);
        if (r.phase === "waking" && !this.wakingUp.has(r.machine)) due.push(Math.max(r.since + HELLO_MS, again));
        if (r.phase === "waking" && permit) due.push(permit.askAt);
        if (r.phase !== "running") continue;
        if (r.owner) due.push(permit?.askAt ?? now);
        const change = standingChangesAt(r.report, this.config.sleep, now);
        if (change !== null) due.push(change);
        if (stands(r, this.config.sleep, now) === "idle" && !this.wakingUp.has(r.machine)) due.push(Math.max(sleepsAt(r, this.config.sleep, updating), again));
      }
    }
    if (this.loads(null).some((load) => sparesToMake(load) > 0)) due.push(Math.max(now, this.sparesRetryAt));
    for (const cell of this.cells.values()) {
      if (this.stillCosts(cell)) due.push(cell.costAt);
      const looks = this.looksAt(cell);
      if (looks !== null) due.push(looks);
    }
    if (due.length) await this.ctx.storage.setAlarm(Math.max(now + 1_000, Math.min(...due)));
    else await this.ctx.storage.deleteAlarm();
  }
}

/** The one pool, placed near the machines ("enam"), like the Desks. */
export function machinePool(env: Env): DurableObjectStub<MachinePool> {
  return env.POOL.get(env.POOL.idFromName("pool"), { locationHint: "enam" });
}

/** The admin form's numbers as settings, or the first field that is not a number. Seconds on the form, ms inside. */
export function machineSettings(form: FormData, current: PoolView): { settings: Settings; cells: { provider: ProviderId; cell: CellId; settings: CellSettings }[] } | { problem: string } {
  const number = (name: string, fallback: number): number | string => {
    const raw = form.get(name);
    if (raw === null || String(raw).trim() === "") return fallback;
    const value = Number(String(raw).trim());
    return Number.isFinite(value) ? value : `${name} must be a number.`;
  };
  const s = current.settings;
  const read: Record<string, number | string> = {
    idleTimeoutS: number("idleTimeoutS", s.sleep.idleTimeoutMs / 1000),
    watchWindowS: number("watchWindowS", s.sleep.watchWindowMs / 1000),
    lingerS: number("lingerS", s.sleep.lingerMs / 1000),
    prewakeS: number("prewakeS", s.sleep.prewakeMs / 1000),
    slowWakeS: number("slowWakeS", s.sleep.slowWakeMs / 1000),
    freeSlotMargin: number("freeSlotMargin", s.pool.freeSlotMargin),
    alertAt: number("alertAt", s.pool.alertAt),
  };
  const providers: Settings["providers"] = {};
  for (const [id, p] of Object.entries(s.providers)) {
    const value = number(`provider.${id}.perAccount`, p.perAccount);
    if (typeof value === "string") return { problem: value };
    providers[id] = { perAccount: value };
  }
  const bad = Object.values(read).find((v) => typeof v === "string");
  if (typeof bad === "string") return { problem: bad };
  const n = read as Record<string, number>;
  const cells: { provider: ProviderId; cell: CellId; settings: CellSettings }[] = [];
  for (const c of current.cells) {
    const reserve = number(`cell.${c.provider}.${c.cell}.reserve`, c.settings.reserve);
    const spares = number(`cell.${c.provider}.${c.cell}.spares`, c.settings.spares);
    const wrong = [reserve, spares].find((v) => typeof v === "string");
    if (typeof wrong === "string") return { problem: wrong };
    cells.push({ provider: c.provider, cell: c.cell, settings: { ...c.settings, reserve: reserve as number, spares: spares as number } });
  }
  return {
    settings: {
      pool: { freeSlotMargin: n.freeSlotMargin!, alertAt: n.alertAt! },
      sleep: { idleTimeoutMs: n.idleTimeoutS! * 1000, watchWindowMs: n.watchWindowS! * 1000, lingerMs: n.lingerS! * 1000, prewakeMs: n.prewakeS! * 1000, slowWakeMs: n.slowWakeS! * 1000 },
      providers,
      cellDefaults: s.cellDefaults,
    },
    cells,
  };
}
