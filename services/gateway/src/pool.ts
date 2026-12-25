// The pool's rules, all pure: the runtime settings, where a new bot goes, who gets a running slot, who gives one up,
// when a bot sleeps, and what to tell the owner. machinepool.ts holds the state and calls these; nothing here does
// I/O, so the specs run against a fake provider with a limit of 2 and no Durable Object.
//
// No overcommit (plan.md Decisions): each account holds a share of a cell's running slots, its bots there up to the
// provider's per-account limit, and the shares of every account never exceed what the cell can run less its reserve.
// So a wake never waits on another account's bots: it runs at once, or waits behind the account's own running bots.
// A new bot that would need a share the cell no longer has is refused as out of stock before it is made. A template
// takes no slot (forking does not wake it, research.md); its rebuild, a spare's first boot, and machines outside the
// pool come out of the cell's reserve. Eviction below stays the safety net for a provider whose soft limit misbehaves.
import type { AccountId, BotId } from "./identity";
import type { CellId, Generation, LivenessReport, MachineName, Occupancy, ProviderId, WakeReason } from "./machine";

/** One cell's numbers, each changed from the admin page at runtime with no deploy. Its running limit is the
 * provider's own, read at every reconcile, so a limit Fly raises is sold at once. */
export interface CellSettings {
  /** Running slots no account's share may use: a template rebuild, a spare's first boot, and machines started
   * outside the pool take them. */
  reserve: number;
  /** Forked, booted-once, suspended machines kept ready for the next Create, so a new bot skips the fork (A1). */
  spares: number;
  /** `draining` takes no new bots and keeps its residents; `retired` once it has none. */
  state: "open" | "draining" | "retired";
}

/** A provider's numbers, the same for every account whatever its plan. */
export interface ProviderSettings {
  /** How many of one account's bots in a cell may run at once; the rest wait their turn behind them. */
  perAccount: number;
}

/** The pool's own numbers. */
export interface PoolSettings {
  /** Free slots each cell keeps: when fewer are free, the idlest bot is suspended ahead of need, because suspending at
   * the moment of a wake measured 4-5 s against 1.9 s with a slot free (A2, A26). */
  freeSlotMargin: number;
  /** Share of a cell's sellable slots reserved, or of its running limit in use at peak, that alerts the owner. */
  alertAt: number;
}

/** When a bot sleeps. */
export interface SleepSettings {
  /** How long to keep a bot after work ends, overlapping any watch window. */
  idleTimeoutMs: number;
  /** A bot a person interacted with this recently is watched: kept awake and never evicted. */
  watchWindowMs: number;
  /** How long a bot lingers after an answer that a person still has in front of them, so what they write next finds it
   * awake. It gives its slot up to a bot that needs one. */
  lingerMs: number;
  /** A bot that is up stays up for a routine due this soon. None is woken ahead of time. */
  prewakeMs: number;
  /** A bot whose wakes usually take longer than this moves to another host while nobody needs it. 0: none ever moves. */
  slowWakeMs: number;
}

export interface Settings {
  pool: PoolSettings;
  sleep: SleepSettings;
  providers: Record<ProviderId, ProviderSettings>;
  /** A cell registered without settings of its own starts from these. */
  cellDefaults: CellSettings;
}

export const DEFAULT_SETTINGS: Settings = {
  pool: { freeSlotMargin: 1, alertAt: 0.7 },
  sleep: { idleTimeoutMs: 10_000, watchWindowMs: 10_000, lingerMs: 60_000, prewakeMs: 15_000, slowWakeMs: 3_500 },
  providers: { sprites: { perAccount: 10 } },
  cellDefaults: { reserve: 2, spares: 1, state: "open" },
};

/** Settings as stored by any version: numbers this version dropped are ignored and new ones take their defaults. */
export function storedSettings(raw: unknown): Settings {
  const s = (raw ?? {}) as Partial<Record<keyof Settings, Record<string, unknown>>> & { version?: number };
  const pick = <T extends object>(defaults: T, from: Record<string, unknown> | undefined): T =>
    Object.fromEntries(Object.entries(defaults).map(([k, v]) => [k, from !== undefined && typeof from[k] === typeof v ? from[k] : v])) as T;
  const providers: Record<ProviderId, ProviderSettings> = { ...DEFAULT_SETTINGS.providers };
  for (const [id, p] of Object.entries((s.providers ?? {}) as Record<string, Record<string, unknown>>)) providers[id] = pick(DEFAULT_SETTINGS.providers[id] ?? { perAccount: 1 }, p);
  const sleep = pick(DEFAULT_SETTINGS.sleep, s.sleep);
  if (!s.version && sleep.watchWindowMs === 300_000) sleep.watchWindowMs = DEFAULT_SETTINGS.sleep.watchWindowMs;
  return {
    pool: pick(DEFAULT_SETTINGS.pool, s.pool),
    sleep,
    providers,
    cellDefaults: storedCellSettings(s.cellDefaults),
  };
}

/** A cell's settings as stored by any version. */
export function storedCellSettings(raw: unknown): CellSettings {
  const c = (raw ?? {}) as Record<string, unknown>;
  const d = DEFAULT_SETTINGS.cellDefaults;
  return {
    reserve: typeof c.reserve === "number" ? c.reserve : d.reserve,
    spares: typeof c.spares === "number" ? c.spares : d.spares,
    state: c.state === "draining" || c.state === "retired" ? c.state : "open",
  };
}

/** A provider's per-account limit; a provider with no setting lets one bot of an account run at a time. */
export function perAccount(settings: Settings, provider: ProviderId): number {
  return settings.providers[provider]?.perAccount ?? 1;
}

export function settingsProblems(settings: Settings, cells: readonly { cell: CellId; settings: CellSettings }[]): string[] {
  const problems: string[] = [];
  const numbers: [string, number][] = [
    ...Object.entries(settings.pool).map(([k, v]) => [`pool.${k}`, v] as [string, number]),
    ...Object.entries(settings.sleep).map(([k, v]) => [`sleep.${k}`, v] as [string, number]),
  ];
  for (const { cell, settings: c } of [{ cell: "defaults", settings: settings.cellDefaults }, ...cells]) {
    numbers.push([`${cell}.reserve`, c.reserve], [`${cell}.spares`, c.spares]);
  }
  for (const [name, value] of numbers) if (!Number.isFinite(value) || value < 0) problems.push(`${name} must be a number of 0 or more.`);
  for (const [id, p] of Object.entries(settings.providers)) {
    if (!Number.isInteger(p.perAccount) || p.perAccount < 1) problems.push(`${id}: bots of one account running at once must be a whole number of 1 or more.`);
  }
  if (settings.pool.alertAt > 1) problems.push("The alert share must be at most 1.");
  return problems;
}

/** A cell's running slots as accounts hold them.
 *
 *   sellable = max(0, runningLimit - reserve)
 *   reserved = Σ over accounts  min(that account's bots in the cell, perAccount)
 *   free     = max(0, sellable - reserved) */
export interface Stock {
  sellable: number;
  reserved: number;
  free: number;
}

export function stock(state: CellState, perAccountLimit: number): Stock {
  const bots = new Map<AccountId, number>();
  for (const r of state.residents.values()) if (r.owner) bots.set(r.owner.account, (bots.get(r.owner.account) ?? 0) + 1);
  const reserved = [...bots.values()].reduce((sum, n) => sum + Math.min(n, perAccountLimit), 0);
  const sellable = Math.max(0, runningLimit(state) - state.settings.reserve);
  return { sellable, reserved, free: Math.max(0, sellable - reserved) };
}

/** One cell as placement sees it, for the account placing a bot. */
export interface CellLoad {
  provider: ProviderId;
  cell: CellId;
  settings: CellSettings;
  stock: Stock;
  /** The placing account's bots already in this cell. */
  accountBots: number;
  perAccount: number;
  spares: number;
  /** Highest running count over the last 7 days, and the running limit it is measured against. */
  peakRunning: number;
  runningLimit: number;
  /** Bots that every move left on a slow host. */
  stillSlow: number;
}

/** Whether the account can put one more bot in the cell: it needs no new slot once it holds its whole share there,
 * and otherwise takes a free one. */
export function hasRoomFor(cell: CellLoad): boolean {
  return cell.settings.state === "open" && (cell.accountBots >= cell.perAccount || cell.stock.free >= 1);
}

/** The cell a new bot goes to. One decider calls this (the pool object), synchronously, and records the claim before
 * any await, so two creates at once can never both take a cell's last slot.
 *
 *   an open cell where the account already has bots and room   -> it (an account's share stays in one cell)
 *   else an open cell with a free slot                         -> the most free, ties by name
 *   else                                                       -> null: out of stock, the create is refused */
export function place(cells: readonly CellLoad[]): CellLoad | null {
  const fits = cells.filter(hasRoomFor);
  const home = fits.filter((c) => c.accountBots > 0).sort((a, b) => b.accountBots - a.accountBots || a.cell.localeCompare(b.cell));
  if (home.length) return home[0]!;
  return [...fits].sort((a, b) => b.stock.free - a.stock.free || a.cell.localeCompare(b.cell))[0] ?? null;
}

/** What to tell the owner, cell by cell: a share of its slots sold or in use at or above the alert line, or none left
 * to sell. The cure is a higher running limit from the provider, or a smaller reserve. */
export function alerts(cells: readonly CellLoad[], settings: PoolSettings): string[] {
  const out: string[] = [];
  for (const c of cells) {
    if (c.settings.state === "retired") continue;
    const { sellable, reserved, free } = c.stock;
    if (sellable > 0 && free === 0) out.push(`${c.cell} is out of stock: all ${sellable} slots it can sell are reserved, so new accounts cannot make bots there. Ask the provider to raise its running limit, or hold less in reserve.`);
    else if (sellable > 0 && reserved / sellable >= settings.alertAt) out.push(`${c.cell} has ${reserved} of ${sellable} slots reserved (${Math.round((reserved / sellable) * 100)}%), at or above the ${Math.round(settings.alertAt * 100)}% alert line.`);
    else if (sellable === 0 && c.runningLimit > 0) out.push(`${c.cell} keeps all ${c.runningLimit} of its slots in reserve, so it sells none.`);
    if (c.runningLimit > 0 && c.peakRunning / c.runningLimit >= settings.alertAt) out.push(`${c.cell} ran ${c.peakRunning} of ${c.runningLimit} at peak (${Math.round((c.peakRunning / c.runningLimit) * 100)}%).`);
    if (c.stillSlow > 0) out.push(`${c.cell} has ${c.stillSlow} ${c.stillSlow === 1 ? "bot that still wakes" : "bots that still wake"} slowly after ${MOST_MOVES} moves to other hosts. Runtime updates shows how long each takes.`);
  }
  return out;
}

/** How a running bot stands, as the pool decides it from the Desk's last report and its own settings. */
export type Standing = "busy" | "watched" | "lingering" | "idle";

/** busy when the report names work; watched when `interactedAt` is within the watch window or `workDueAt` is within
 * the prewake; lingering when `answeredAt` is within the linger time; otherwise idle. Pure. */
export function standing(report: LivenessReport | null, sleep: SleepSettings, now: number): Standing {
  if (!report || report.busy.length) return "busy";
  if (report.interactedAt !== null && now - report.interactedAt < sleep.watchWindowMs) return "watched";
  if (report.workDueAt !== null && report.workDueAt - now <= sleep.prewakeMs) return "watched";
  if (report.answeredAt != null && now - report.answeredAt < sleep.lingerMs) return "lingering";
  return "idle";
}

/** Whether a bot standing so gives its slot up to another's need. */
function yields(standing: Standing): boolean {
  return standing === "idle" || standing === "lingering";
}

/** When a running bot's standing changes by time alone (its watch window or linger time lapses, a due time comes into
 * the prewake), so the pool's alarm wakes for it. Null when only a new report can change it. */
export function standingChangesAt(report: LivenessReport | null, sleep: SleepSettings, now: number): number | null {
  if (!report || report.busy.length) return null;
  const times = [
    report.interactedAt === null ? null : report.interactedAt + sleep.watchWindowMs,
    report.answeredAt == null ? null : report.answeredAt + sleep.lingerMs,
    report.workDueAt === null ? null : report.workDueAt - sleep.prewakeMs,
  ].filter((t): t is number => t !== null && t > now);
  return times.length ? Math.min(...times) : null;
}

/** What its wakes say of the host a machine sleeps on. Each host loads a machine's memory at its own speed, some at half
 * that of others. Started anew from its disk, the machine goes to whichever has room. */
export interface Host {
  /** How long the last wakes there took, newest first, in ms. */
  wakes: readonly number[];
  /** The moves that led here, none long after the one before, and when the last was. */
  moves: number;
  movedAt: number;
}

/** What a machine is up for: its person, or the bot's own routines and events; `pool` when nobody of its account woke it. */
export type AwakeFor = "person" | "background" | "pool";

/** A machine of a cell and what the pool knows of it. */
export interface Resident {
  machine: MachineName;
  /** Null for a spare: forked and booted once, with no bot yet. */
  owner: { account: AccountId; bot: BotId } | null;
  /** asleep: holds no slot. waking: admitted, its box not yet reported. running: holds a slot. suspending: chosen to
   * sleep and fenced by its Desk, its slot free only once the provider's suspend returns. */
  phase: "asleep" | "waking" | "running" | "suspending";
  generation: Generation;
  /** The Desk's last report for this generation; null until the first. A running bot with none counts as busy. */
  report: LivenessReport | null;
  /** Time without work includes the watch window, so the two grace periods overlap. */
  idleSince: number | null;
  since: number;
  host: Host;
  /** Asleep, and a restart would end nothing its bot left running. */
  restartable: boolean;
  awakeFor: AwakeFor;
}

export function newResident(machine: MachineName, owner: Resident["owner"], since: number): Resident {
  return { machine, owner, phase: "asleep", generation: 0, report: null, idleSince: null, since, host: { wakes: [], moves: 0, movedAt: 0 }, restartable: false, awakeFor: "person" };
}

export interface CellState {
  settings: CellSettings;
  residents: ReadonlyMap<MachineName, Resident>;
  /** Wakes waiting, in order: a turn or an event ahead of an intent, else first come first served. A machine is in it
   * at most once; a later, more urgent reason moves it up, never back. One waits for its account's share (its own
   * running bots), another for a slot of the cell; neither waits behind another account's share. */
  waiting: readonly { machine: MachineName; why: WakeReason; warm: string | null; at: number }[];
  /** Machines the provider ran here at the last reconcile that the pool does not hold as running (a stray, or one
   * started outside the pool): they take slots all the same. */
  strays?: number;
  /** The provider's own running limit at the last reconcile. Until the provider has answered once, nothing runs. */
  providerLimit?: number;
}

/** How many of the cell's machines may run at once: the provider's own limit. */
export function runningLimit(state: CellState): number {
  return state.providerLimit ?? 0;
}

/** The account's machines in the cell holding a slot now. */
export function accountAwake(state: CellState, account: AccountId): number {
  let count = 0;
  for (const r of state.residents.values()) if (r.owner?.account === account && r.phase !== "asleep") count++;
  return count;
}

/** Slots in use: every resident waking, running, or suspending (a suspend frees its slot only when it completes). */
export function occupied(state: CellState): number {
  let count = state.strays ?? 0;
  for (const r of state.residents.values()) if (r.phase !== "asleep") count++;
  return count;
}

export type Admission =
  /** It is already running or waking: nothing to take; ring its doorbell. */
  | { kind: "already" }
  /** A slot is its own, and its generation rises. `evict` names an idle bot to fence and suspend first when no slot
   * was free: that bot's slot is given to the waker now, so two wakes cannot both be promised it. */
  | { kind: "go"; generation: Generation; evict: MachineName | null }
  /** `account`: the account's share is running. `cell`: every slot of the cell is busy, watched, waking, or suspending. */
  | { kind: "wait"; ahead: number; behind: "account" | "cell" };

/** Decide one wake. The only function that hands out a slot.
 *
 *   resident waking or running                -> already
 *   it, or a wake of its account, is waiting  -> wait     (an account's wakes never overtake each other)
 *   its account's share is running            -> go, evicting one of the account's own bots that is idle (or, for
 *                                                anything but an intent, watched only because someone looked at it),
 *                                                whose slot it takes; else wait behind the account
 *   occupied < runningLimit                   -> go       (phase := waking, generation + 1)
 *   another wake waits for a slot of the cell -> wait     (a wake never overtakes the cell's line)
 *   else victim(state) exists                 -> go, evict (victim := suspending; it is still fenced at its Desk)
 *   else                                      -> wait
 *
 * Calling it again for the same machine returns `already` or its unchanged place in line. */
export function admit(state: CellState, machine: MachineName, why: WakeReason, warm: string | null, sleep: SleepSettings, perAccountLimit: number, now: number): { state: CellState; admission: Admission } {
  const resident = state.residents.get(machine);
  if (!resident) throw new Error(`${machine} is not a resident of this cell`);
  if (resident.phase === "waking" || resident.phase === "running") {
    const awakeFor = foremost(resident.awakeFor, wokenFor(why));
    return { state: awakeFor === resident.awakeFor ? state : withResident(state, { ...resident, awakeFor }), admission: { kind: "already" } };
  }
  const account = resident.owner?.account ?? null;
  const atShare = account !== null && accountAwake(state, account) >= perAccountLimit;
  const behind = atShare ? "account" : "cell";
  const own = (w: { machine: MachineName }) => w.machine === machine || (account !== null && state.residents.get(w.machine)?.owner?.account === account);
  if (resident.phase === "suspending" || state.waiting.some(own)) return line(state, machine, why, warm, behind, now);
  let evict: MachineName | null = null;
  if (atShare) {
    evict = victim(state, sleep, now, { account, watched: urgent(why) });
    if (evict === null) return line(state, machine, why, warm, "account", now);
  } else if (occupied(state) >= runningLimit(state)) {
    if (state.waiting.some((w) => waitsForCell(state, w, perAccountLimit))) return line(state, machine, why, warm, "cell", now);
    evict = victim(state, sleep, now);
    if (evict === null) return line(state, machine, why, warm, "cell", now);
  }
  const generation = resident.generation + 1;
  const fenced = evict === null ? state : withResident(state, { ...state.residents.get(evict)!, phase: "suspending", since: now });
  const next = withResident(fenced, { ...resident, phase: "waking", generation, report: null, idleSince: null, since: now, restartable: false, awakeFor: wokenFor(why) });
  return { state: next, admission: { kind: "go", generation, evict } };
}

/** A waiting wake held by the cell, not by its account's share: a spare, or a bot whose account is below its share. */
function waitsForCell(state: CellState, waiter: { machine: MachineName }, perAccountLimit: number): boolean {
  const owner = state.residents.get(waiter.machine)?.owner ?? null;
  return owner === null || accountAwake(state, owner.account) < perAccountLimit;
}

/** Whether a wake of the machine can go ahead before the pool, just back in memory, has read what runs at the provider:
 * it is asleep and a slot is free, and the provider still refuses what does not fit. */
export function sleepsWithRoom(state: CellState, machine: MachineName): boolean {
  return state.residents.get(machine)?.phase === "asleep" && occupied(state) < runningLimit(state);
}

/** The bot that matters least right now: idle, the longest so, then lingering. Never busy, watched, waking, suspending,
 * or one with no report yet. With `of`, only that account's bots, and when `of.watched` also one watched only because
 * someone looked at it (never one with work due), the least recently looked at, last of all. Null when there is none. */
export function victim(state: CellState, sleep: SleepSettings, now: number, of?: { account: AccountId; watched: boolean }): MachineName | null {
  let best: { r: Resident; rank: number; at: number } | null = null;
  for (const r of state.residents.values()) {
    if (r.phase !== "running" || !r.owner || (of && r.owner.account !== of.account)) continue;
    const s = standing(r.report, sleep, now);
    const lookedAt = s === "watched" && of?.watched && !dueSoon(r.report!, sleep, now);
    if (!yields(s) && !lookedAt) continue;
    const candidate = { r, rank: ["idle", "lingering", "watched"].indexOf(s), at: yields(s) ? idleAt(r) : r.report!.interactedAt ?? 0 };
    if (!best || candidate.rank < best.rank || (candidate.rank === best.rank && (candidate.at < best.at || (candidate.at === best.at && r.machine < best.r.machine)))) best = candidate;
  }
  return best?.r.machine ?? null;
}

function dueSoon(report: LivenessReport, sleep: SleepSettings, now: number): boolean {
  return report.workDueAt !== null && report.workDueAt - now <= sleep.prewakeMs;
}

/** Apply a Desk's report. Dropped when its generation is not the resident's or its seq is not above the last.
 * `hold` is the keep-awake lease to set: until a while ahead, or null to release it for idle. */
export function reported(state: CellState, machine: MachineName, report: LivenessReport, sleep: SleepSettings, now: number): { state: CellState; hold: number | null; dropped: boolean } {
  const resident = state.residents.get(machine);
  if (!resident || report.generation !== resident.generation || (resident.report && report.seq <= resident.report.seq) || resident.phase === "asleep" || resident.phase === "suspending") {
    return { state, hold: null, dropped: true };
  }
  const idle = standing(report, sleep, now) === "idle";
  const next: Resident = {
    ...resident,
    ...(resident.phase === "waking" ? { phase: "running", since: now } : {}),
    report,
    idleSince: report.busy.length ? null : (resident.idleSince ?? Math.min(now, report.firstAttemptAt ?? now)),
    awakeFor: foremost(resident.awakeFor, usedFor(resident, report)),
  };
  return { state: withResident(state, next), hold: idle ? null : now + HOLD_MS, dropped: false };
}

/** Who a report shows the machine to be used for, as others can use one that is already up. */
function usedFor(before: Resident, { busy, interactedAt }: LivenessReport): AwakeFor {
  const came = interactedAt !== null && interactedAt > (before.report ? (before.report.interactedAt ?? 0) : before.since);
  if (came || busy.includes("ask")) return "person";
  return busy.some((why) => WORK.includes(why)) ? "background" : "pool";
}

/** From when a report has the account pay for its machine, from the start on when it was woken for it. Null when the
 * report adds nothing to pay for: nobody of the account uses the machine, or none does again after `paidUntil`. */
export function paidFrom(before: Resident, after: Resident, wokenAt: number, now: number): number | null {
  if (after.awakeFor === "pool") return null;
  if (before.phase === "waking") return Math.max(wokenAt, now - STARTING_MS);
  return usedFor(before, after.report!) === "pool" ? null : now;
}

/** Until when the account pays for a machine with nothing more to do: while it waits for more, and falls asleep after.
 * An update or a provider can keep it up longer, and nobody can reach one that is lost: neither is the account's to
 * pay. Null while it is in use. */
export function paidUntil(before: Resident, after: Resident, sleep: SleepSettings, now: number): number | null {
  const { busy, interactedAt, answeredAt, workDueAt } = after.report!;
  if (busy.length) return busy.every((why) => why === "lost") ? now : null;
  const lingered = before.report?.answeredAt == null ? 0 : Math.min(now, before.report.answeredAt + sleep.lingerMs);
  const waits = Math.max(
    sleepsAt(after, sleep, new Map()),
    interactedAt === null ? 0 : interactedAt + sleep.watchWindowMs,
    answeredAt == null ? lingered : answeredAt + sleep.lingerMs,
  );
  const due = workDueAt !== null && workDueAt - sleep.prewakeMs <= waits ? workDueAt : 0;
  return Math.max(waits, due) + FALLING_ASLEEP_MS;
}

/** Until when bots are held for new software on its way to them. */
export type Updating = ReadonlyMap<MachineName, number>;

/** When an idle bot may sleep. With nobody there it sleeps at once, if it can: what it was awake for is done. */
export function sleepsAt(r: Resident, sleep: SleepSettings, updating: Updating): number {
  if (r.awakeFor !== "background") return idleAt(r) + sleep.idleTimeoutMs;
  return Math.max(r.report?.freezable ? idleAt(r) : idleAt(r) + sleep.idleTimeoutMs, updating.get(r.machine) ?? 0);
}

/** Bots to suspend now, each to be confirmed idle at its Desk first (`MachineSink.confirmIdle`):
 *   - every idle bot whose time to sleep has come (`sleepsAt`, A7)
 *   - and, while fewer than `margin` slots are free, the idlest others, lingering ones last (the safety net)
 * Oldest idle first. A suspend whose confirm answers `busy` is dropped; the bot stays running. */
export function toSuspend(state: CellState, sleep: SleepSettings, margin: number, now: number, updating: Updating = new Map()): MachineName[] {
  const lingers = (r: Resident) => standing(r.report, sleep, now) === "lingering";
  const yielding = [...state.residents.values()]
    .filter((r) => r.phase === "running" && r.owner && yields(standing(r.report, sleep, now)))
    .sort((a, b) => Number(lingers(a)) - Number(lingers(b)) || idleAt(a) - idleAt(b) || a.machine.localeCompare(b.machine));
  const chosen = yielding.filter((r) => !lingers(r) && now >= sleepsAt(r, sleep, updating)).map((r) => r.machine);
  let free = runningLimit(state) - occupied(state) + chosen.length;
  for (const r of yielding) {
    if (free >= margin) break;
    if (chosen.includes(r.machine)) continue;
    chosen.push(r.machine);
    free++;
  }
  return yielding.map((r) => r.machine).filter((m) => chosen.includes(m));
}

/** Woken machines whose box never said a word: it cannot start, and would otherwise count as busy for good. */
export function mute(state: CellState, now: number): MachineName[] {
  return [...state.residents.values()].filter((r) => r.phase === "waking" && now - r.since >= HELLO_MS).map((r) => r.machine);
}

/** A wake let out of the line, with what it was asked for. */
export interface Admitted {
  machine: MachineName;
  generation: Generation;
  why: WakeReason;
  warm: string | null;
}

/** A suspend completed: the slot frees and goes to the first in line it can take (`admitWaiters`), whose machine the
 * caller wakes. */
export function suspended(state: CellState, machine: MachineName, perAccountLimit: number, now: number): { state: CellState; admitted: Admitted[] } {
  const resident = state.residents.get(machine);
  if (!resident) return { state, admitted: [] };
  const asleep = withResident(state, { ...resident, phase: "asleep", report: null, idleSince: null, since: now });
  const [next, admitted] = admitWaiters(asleep, perAccountLimit, now);
  return { state: next, admitted };
}

/** The machine is up, or its doorbell gave up: only now can it be idle, however long the wake took. */
export function awake(state: CellState, machine: MachineName, now: number): CellState {
  const r = state.residents.get(machine);
  return !r || r.idleSince === null ? state : withResident(state, { ...r, idleSince: now });
}

/** A wake of the machine took `ms`, from its doorbell to the answer, after `asleepMs` asleep. Tells of its host only
 * when that is what it waited for: not for the end of its falling asleep, nor when something else had woken it. */
export function woken(state: CellState, machine: MachineName, ms: number, asleepMs: number): CellState {
  const r = state.residents.get(machine);
  if (!r || asleepMs < SOUND_ASLEEP_MS || ms < AWAKE_MS) return state;
  return withResident(state, { ...r, host: { ...r.host, wakes: [ms, ...r.host.wakes].slice(0, WAKES_KEPT) } });
}

/** How long a wake takes on the host, once a few tell. */
export function usualWake({ wakes }: Host): number | null {
  return wakes.length < WAKES_NEEDED ? null : [...wakes].sort((a, b) => a - b)[wakes.length >> 1]!;
}

function slow(r: Resident, sleep: SleepSettings): boolean {
  return sleep.slowWakeMs > 0 && (usualWake(r.host) ?? 0) > sleep.slowWakeMs;
}

const movesLately = ({ moves, movedAt }: Host, now: number) => (now - movedAt < MOVES_COUNT_MS ? moves : 0);

/** Whether the bot wakes slowly wherever it moved, so its host is not why. */
export function stillSlow(r: Resident, sleep: SleepSettings, now: number): boolean {
  return slow(r, sleep) && movesLately(r.host, now) >= MOST_MOVES;
}

/** When a sleeping bot on a slow host moves to another; null for one with no reason to, or that a restart would harm. */
export function movesAt(r: Resident, sleep: SleepSettings, now: number): number | null {
  if (r.phase !== "asleep" || !r.owner || !r.restartable || !slow(r, sleep) || stillSlow(r, sleep, now)) return null;
  return r.since + MOVE_AFTER_MS;
}

/** The bot to move now, the one asleep the longest. None while a wake waits or only the free slots a wake may need are
 * left. */
export function toMove(state: CellState, sleep: SleepSettings, margin: number, now: number): MachineName | null {
  if (state.waiting.length || runningLimit(state) - occupied(state) <= margin) return null;
  const due = [...state.residents.values()].filter((r) => (movesAt(r, sleep, now) ?? Infinity) <= now);
  return due.sort((a, b) => a.since - b.since || a.machine.localeCompare(b.machine))[0]?.machine ?? null;
}

/** The bot's machine is about to be stopped, to start on another host: a wake asked meanwhile waits behind that, as
 * behind a suspend. Should it stay after all, its next sleep decides again. */
export function startMove(state: CellState, machine: MachineName, now: number): CellState {
  const r = state.residents.get(machine);
  return r ? withResident(state, { ...r, phase: "suspending", since: now, restartable: false }) : state;
}

export function moved(state: CellState, machine: MachineName, now: number): CellState {
  const r = state.residents.get(machine);
  return r ? withResident(state, { ...r, host: { wakes: [], moves: movesLately(r.host, now) + 1, movedAt: now } }) : state;
}

/** A machine gone from the cell for good (its bot deleted): its slot and its place in line free, and the line moves up. */
export function left(state: CellState, machine: MachineName, perAccountLimit: number, now: number): { state: CellState; admitted: Admitted[] } {
  if (!state.residents.has(machine)) return { state, admitted: [] };
  const residents = new Map(state.residents);
  residents.delete(machine);
  const gone = { ...state, residents, waiting: state.waiting.filter((w) => w.machine !== machine) };
  const [next, admitted] = admitWaiters(gone, perAccountLimit, now);
  return { state: next, admitted };
}

/** Bring the pool's belief to what the provider reports running (`Occupancy`: its names, and its own count, which wins
 * for `occupied` when higher, since Fly's limit is soft under races): machines it thought running that are not become
 * asleep (freeing slots, admitting waiters in order); machines running that it thought asleep become running with
 * no report (counted busy until their Desk reports). A resident whose phase began within `SETTLE_MS` is left alone.
 * `observed` is what the meter records: each machine seen running, and each awake stretch that ended. */
export function reconcile(state: CellState, occupancy: Occupancy, perAccountLimit: number, now: number): {
  state: CellState;
  admitted: Admitted[];
  ended: { machine: MachineName; generation: Generation; at: number }[];
  drift: number;
} {
  const running = new Set(occupancy.names);
  const ended: { machine: MachineName; generation: Generation; at: number }[] = [];
  let next = state;
  for (const r of state.residents.values()) {
    if (now - r.since < SETTLE_MS[r.phase]) continue;
    const seen = running.has(r.machine);
    if (seen && (r.phase === "asleep" || r.phase === "suspending")) {
      next = withResident(next, { ...r, phase: "running", generation: r.generation + 1, report: null, idleSince: null, since: now, restartable: false, awakeFor: "pool" });
    } else if (!seen && r.phase !== "asleep") {
      ended.push({ machine: r.machine, generation: r.generation, at: now });
      next = withResident(next, { ...r, phase: "asleep", report: null, idleSince: null, since: now });
    }
  }
  const own = occupied({ ...next, strays: 0 });
  next = { ...next, strays: Math.max(0, occupancy.running - own), providerLimit: occupancy.runningLimit > 0 ? occupancy.runningLimit : next.providerLimit };
  const [admittedState, admitted] = admitWaiters(next, perAccountLimit, now);
  return { state: admittedState, admitted, ended, drift: occupancy.running - own };
}

/** The provider refused a wake `admit` let go (its cell was full after all): the machine holds no slot and goes to
 * the head of the line, which it would have led, so the next free slot is its. */
export function refused(state: CellState, machine: MachineName, why: WakeReason, warm: string | null, now: number): CellState {
  const r = state.residents.get(machine);
  if (!r) return state;
  const next = withResident(state, { ...r, phase: "asleep", report: null, idleSince: null, since: now });
  return { ...next, waiting: [{ machine, why, warm, at: now }, ...next.waiting.filter((w) => w.machine !== machine)] };
}

/** Past any suspend still under way, or any wake that waits for one, and for the rest past the list's own delay. */
export const SETTLE_MS: Record<Resident["phase"], number> = { asleep: 15_000, waking: 60_000, running: 15_000, suspending: 60_000 };

/** How often the pool reads a cell's provider: often while any machine there is awake (its truth decides who waits,
 * and it bounds how late an awake stretch's end is recorded), rarely otherwise. */
export function reconcileEveryMs(state: CellState): number {
  for (const r of state.residents.values()) if (r.phase !== "asleep") return RECONCILE_AWAKE_MS;
  return RECONCILE_ASLEEP_MS;
}

/** Spares to fork now: the cell's `spares` setting, no more than it has free slots to sell, since a spare is only
 * claimed by a bot that takes one. */
export function sparesToMake(cell: CellLoad): number {
  if (cell.settings.state !== "open") return 0;
  return Math.max(0, Math.min(cell.settings.spares - cell.spares, cell.stock.free - cell.spares));
}

const WAKES_KEPT = 5;
const WAKES_NEEDED = 3;
/** A provider can take this long to put a machine to sleep, though it answers at once. */
export const SOUND_ASLEEP_MS = 30_000;
/** No machine that slept answers its doorbell sooner. */
const AWAKE_MS = 1_000;
/** Nobody is likely to write to a bot asleep this long in the seconds its move takes. */
export const MOVE_AFTER_MS = 30 * 60_000;
const MOST_MOVES = 3;
/** Moves further apart than this do not add up. */
const MOVES_COUNT_MS = 7 * 24 * 60 * 60_000;

/** What of a machine's reasons to be busy is the bot's own work. The rest is the box's own upkeep. */
const WORK = ["turn", "session", "land", "check"];
/** How long a machine takes to start, and to fall asleep, when all is well. What it takes beyond that is not the account's
 * to pay. */
export const STARTING_MS = 10_000;
export const FALLING_ASLEEP_MS = 10_000;

/** How far ahead the keep-awake lease is set for a busy or watched bot; the pool renews it before it lapses. */
export const HOLD_MS = 10 * 60_000;
/** Far past any box's first word after a wake, a first boot on a slow host included. */
export const HELLO_MS = 3 * 60_000;
export const RECONCILE_AWAKE_MS = 30_000;
export const RECONCILE_ASLEEP_MS = 10 * 60_000;

function withResident(state: CellState, resident: Resident): CellState {
  const residents = new Map(state.residents);
  residents.set(resident.machine, resident);
  return { ...state, residents };
}

function idleAt(r: Resident): number {
  return r.idleSince ?? r.since;
}

/** A turn, an event, a create, a terminal or a routine outranks a mere intent, and a move, which can wait. */
function urgent(why: WakeReason): boolean {
  return why !== "intent" && why !== "move";
}

function wokenFor(why: WakeReason): AwakeFor {
  if (why === "move") return "pool";
  return why === "automation" || why === "event" ? "background" : "person";
}

const forPerson = (why: WakeReason) => wokenFor(why) === "person";

function foremost(a: AwakeFor, b: AwakeFor): AwakeFor {
  return a === "person" || b === "pool" ? a : b === "person" || a === "pool" ? b : a;
}

function line(state: CellState, machine: MachineName, why: WakeReason, warm: string | null, behind: "account" | "cell", now: number): { state: CellState; admission: Admission } {
  const at = state.waiting.findIndex((w) => w.machine === machine);
  const existing = at >= 0 ? state.waiting[at]! : null;
  if (existing && (urgent(existing.why) || !urgent(why))) {
    const came = forPerson(why) && !forPerson(existing.why);
    const waiting = came ? state.waiting.with(at, { ...existing, why: "message", warm: warm ?? existing.warm }) : state.waiting;
    return { state: came ? { ...state, waiting } : state, admission: { kind: "wait", ahead: aheadOf(state, at), behind } };
  }
  const rest = state.waiting.filter((w) => w.machine !== machine);
  const asks = existing && forPerson(existing.why) ? forPerson(why) ? why : "message" : why;
  const entry = { machine, why: asks, warm: warm ?? existing?.warm ?? null, at: existing?.at ?? now };
  const place = urgent(why) ? rest.findIndex((w) => !urgent(w.why)) : -1;
  const waiting = place < 0 ? [...rest, entry] : [...rest.slice(0, place), entry, ...rest.slice(place)];
  const next = { ...state, waiting };
  return { state: next, admission: { kind: "wait", ahead: aheadOf(next, waiting.indexOf(entry)), behind } };
}

/** How many wakes go before the one at `index`: those before it that it must not overtake. */
function aheadOf(state: CellState, index: number): number {
  const owner = state.residents.get(state.waiting[index]!.machine)?.owner ?? null;
  return state.waiting.slice(0, index).filter((w) => {
    const o = state.residents.get(w.machine)?.owner ?? null;
    return owner === null || o === null || o.account === owner.account;
  }).length;
}

/** Let out of the line, in order, every wake that can run now: its account below its share and a slot of the cell
 * free. One that cannot stays in place, and those behind it of other accounts go on past it; one of the same account
 * never overtakes it. A machine still suspending waits behind its own suspend. */
function admitWaiters(state: CellState, perAccountLimit: number, now: number): [CellState, Admitted[]] {
  const admitted: Admitted[] = [];
  const kept: CellState["waiting"][number][] = [];
  const held = new Set<AccountId | null>();
  let next = state;
  for (const w of state.waiting) {
    const r = next.residents.get(w.machine);
    if (!r || r.phase === "running" || r.phase === "waking") continue;
    const account = r.owner?.account ?? null;
    const canRun =
      r.phase !== "suspending" &&
      !(account !== null && held.has(account)) &&
      !(account !== null && accountAwake(next, account) >= perAccountLimit) &&
      occupied(next) < runningLimit(next);
    if (!canRun) {
      kept.push(w);
      if (account !== null) held.add(account);
      continue;
    }
    const generation = r.generation + 1;
    next = withResident(next, { ...r, phase: "waking", generation, report: null, idleSince: null, since: now, restartable: false, awakeFor: wokenFor(w.why) });
    admitted.push({ machine: r.machine, generation, why: w.why, warm: w.warm });
  }
  return [{ ...next, waiting: kept }, admitted];
}
