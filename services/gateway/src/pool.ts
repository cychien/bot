// The pool's rules, all pure: the runtime settings, where a new bot goes, who gets a running slot, who gives one up,
// when a bot sleeps, and what to tell the owner. machinepool.ts holds the state and calls these; nothing here does
// I/O, so the specs run against a fake provider with a limit of 2 and no Durable Object.
//
// Any account may make any number of bots; what a plan sells is how many of them run at once, its share. A wake past the
// share waits behind the account's own running bots. The shares together may exceed what a cell runs, so a wake can
// also wait for a slot of its cell, but never behind another account that waits for its own share. The cell's reserve
// goes to no bot: a template's rebuild, a spare's first boot and machines outside the pool come out of it.
import type { AccountId, BotId } from "./identity";
import type { CellId, Generation, Listed, LivenessReport, MachineName, Occupancy, ProviderId, WakeReason } from "./machine";

/** One cell's numbers, each changed from the admin page at runtime with no deploy. Its running limit is the
 * provider's own, read at every reconcile, so a limit Fly raises is used at once. */
export interface CellSettings {
  /** Running slots no bot may use: a template rebuild, a spare's first boot, and machines started outside the pool
   * take them. */
  reserve: number;
  /** Forked, booted-once, suspended machines kept ready for the next Create, so a new bot skips the fork (A1). */
  spares: number;
  /** `draining` takes no new bots and keeps its residents; `retired` once it has none. */
  state: "open" | "draining" | "retired";
}

/** A provider's numbers, the same for every account whatever its plan. */
export interface ProviderSettings {
  /** The most of one account's bots in a cell that may run at once, also on a plan that sets no number of its own. */
  perAccount: number;
}

/** The pool's own numbers. */
export interface PoolSettings {
  /** Free slots each cell keeps: when fewer are free, the idlest bot is suspended ahead of need, because suspending at
   * the moment of a wake measured 4-5 s against 1.9 s with a slot free (A2, A26). */
  freeSlotMargin: number;
  /** Share of a cell's running limit in use that alerts the owner. */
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

/** How many of an account's bots may run in the cell at once. */
export type ShareOf = (account: AccountId) => number;

/** One cell as placement sees it, for the account placing a bot. */
export interface CellLoad {
  provider: ProviderId;
  cell: CellId;
  settings: CellSettings;
  /** Slots for bots: the running limit less the reserve. */
  slots: number;
  /** How many more bots could run now. */
  free: number;
  bots: number;
  /** The placing account's bots already in this cell. */
  accountBots: number;
  spares: number;
  running: number;
  runningLimit: number;
  /** Wakes in line for a slot of the cell, rather than for their own account's share. */
  waiting: number;
  /** Bots that every move left on a slow host. */
  stillSlow: number;
}

/** Whether a new bot can go to the cell: one it could never run there is refused before it is made. */
export function takesBots(cell: CellLoad): boolean {
  return cell.settings.state === "open" && cell.slots >= 1;
}

/** The cell a new bot goes to: one where the account already has bots, else the one with the most free, ties by the
 * fewest bots, then by name. Null: out of stock, the create is refused. */
export function place(cells: readonly CellLoad[]): CellLoad | null {
  const fits = cells.filter(takesBots);
  const home = fits.filter((c) => c.accountBots > 0).sort((a, b) => b.accountBots - a.accountBots || a.cell.localeCompare(b.cell));
  if (home.length) return home[0]!;
  return [...fits].sort((a, b) => b.free - a.free || a.bots - b.bots || a.cell.localeCompare(b.cell))[0] ?? null;
}

/** What to tell the owner, cell by cell. The cure for a full one is a higher running limit from the provider, or
 * another cell. */
export function alerts(cells: readonly CellLoad[], settings: PoolSettings): string[] {
  const out: string[] = [];
  for (const c of cells) {
    if (c.settings.state === "retired") continue;
    if (c.runningLimit > 0 && c.slots === 0) out.push(`${c.cell} keeps all ${c.runningLimit} of its slots in reserve, so no bot can run there.`);
    if (c.slots > 0 && c.waiting > 0) out.push(`${c.cell} has ${c.waiting} ${c.waiting === 1 ? "bot" : "bots"} in line for one of its ${c.slots} slots. Ask the provider to raise its running limit, or register another cell.`);
    if (c.runningLimit > 0 && c.running / c.runningLimit >= settings.alertAt) out.push(`${c.cell} runs ${c.running} of ${c.runningLimit} machines (${Math.round((c.running / c.runningLimit) * 100)}%), at or above the ${Math.round(settings.alertAt * 100)}% alert line.`);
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

/** How a running bot stands. One that only visitors use is idle, though its box may not have said a word. */
export function stands(r: Resident, sleep: SleepSettings, now: number): Standing {
  return r.report === null && r.awakeFor === "visitor" ? "idle" : standing(r.report, sleep, now);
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

/** What a machine is up for: its person, the bot's own routines and events, or a visitor of a page it shows; `pool` when
 * none of them woke it. */
export type AwakeFor = "person" | "background" | "visitor" | "pool";
const FOREMOST: readonly AwakeFor[] = ["person", "background", "visitor", "pool"];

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
  /** How long visitors alone had it up since its bot last shared a page, without the visit still going on. */
  visitedMs: number;
}

export function newResident(machine: MachineName, owner: Resident["owner"], since: number): Resident {
  return { machine, owner, phase: "asleep", generation: 0, report: null, idleSince: null, since, host: { wakes: [], moves: 0, movedAt: 0 }, restartable: false, awakeFor: "person", visitedMs: 0 };
}

/** Its bot shared a page, so visitors may have it up as long as at first. */
export function shared(state: CellState, machine: MachineName): CellState {
  const r = state.residents.get(machine);
  return r ? withResident(state, { ...r, visitedMs: 0 }) : state;
}

function visited(r: Resident, now: number): number {
  return r.visitedMs + (r.phase === "running" && r.awakeFor === "visitor" ? Math.max(0, now - r.since) : 0);
}

/** Whether visitors used up what one share of a page allows. */
export function visitsOver(r: Resident, now: number): boolean {
  return visited(r, now) >= VISITS_MS;
}

function upFor(r: Resident, awakeFor: AwakeFor, now: number): Resident {
  return awakeFor === r.awakeFor ? r : { ...r, awakeFor, visitedMs: visited(r, now) };
}

export function suspending(r: Resident, now: number): Resident {
  return { ...r, phase: "suspending", since: now, visitedMs: visited(r, now) };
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

/** How many of its bots may run at once. */
export function botSlots(state: CellState): number {
  return Math.max(0, runningLimit(state) - state.settings.reserve);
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

/** How many more bots could run now, below zero while too many do. What is no bot's uses the reserve first. */
export function room(state: CellState): number {
  let bots = 0;
  for (const r of state.residents.values()) if (r.owner && r.phase !== "asleep") bots++;
  return Math.min(botSlots(state) - bots, runningLimit(state) - occupied(state));
}

function hasSlotFor(state: CellState, resident: Resident): boolean {
  return resident.owner ? room(state) >= 1 : occupied(state) < runningLimit(state);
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
 *   a slot of the cell is free                -> go       (phase := waking, generation + 1)
 *   another wake waits for a slot of the cell -> wait     (a wake never overtakes the cell's line)
 *   else victim(state) exists                 -> go, evict (victim := suspending; it is still fenced at its Desk)
 *   else                                      -> wait
 *
 * Calling it again for the same machine returns `already` or its unchanged place in line. */
export function admit(state: CellState, machine: MachineName, why: WakeReason, warm: string | null, sleep: SleepSettings, share: ShareOf, now: number): { state: CellState; admission: Admission } {
  const resident = state.residents.get(machine);
  if (!resident) throw new Error(`${machine} is not a resident of this cell`);
  if (resident.phase === "waking" || resident.phase === "running") {
    const used = upFor(resident, foremost(resident.awakeFor, wokenFor(why)), now);
    return { state: used === resident ? state : withResident(state, used), admission: { kind: "already" } };
  }
  const account = resident.owner?.account ?? null;
  const atShare = account !== null && accountAwake(state, account) >= share(account);
  const behind = atShare ? "account" : "cell";
  const own = (w: { machine: MachineName }) => w.machine === machine || (account !== null && state.residents.get(w.machine)?.owner?.account === account);
  if (resident.phase === "suspending" || state.waiting.some(own)) return line(state, machine, why, warm, behind, now);
  let evict: MachineName | null = null;
  if (atShare) {
    evict = victim(state, sleep, now, { account, watched: urgent(why) });
    if (evict === null) return line(state, machine, why, warm, "account", now);
  } else if (!hasSlotFor(state, resident)) {
    if (waitingForCell(state, share) > 0) return line(state, machine, why, warm, "cell", now);
    evict = victim(state, sleep, now);
    if (evict === null) return line(state, machine, why, warm, "cell", now);
  }
  const generation = resident.generation + 1;
  const fenced = evict === null ? state : withResident(state, suspending(state.residents.get(evict)!, now));
  const next = withResident(fenced, { ...resident, phase: "waking", generation, report: null, idleSince: null, since: now, restartable: false, awakeFor: wokenFor(why) });
  return { state: next, admission: { kind: "go", generation, evict } };
}

/** How many wakes wait for the cell, not for their account's share: a spare's, or a bot's whose account is below it. */
export function waitingForCell(state: CellState, share: ShareOf): number {
  return state.waiting.filter((w) => {
    const owner = state.residents.get(w.machine)?.owner ?? null;
    return owner === null || accountAwake(state, owner.account) < share(owner.account);
  }).length;
}

/** Whether a wake of the machine can go ahead before the pool, just back in memory, has read what runs at the provider:
 * it is asleep and a slot is free, and the provider still refuses what does not fit. */
export function sleepsWithRoom(state: CellState, machine: MachineName): boolean {
  return state.residents.get(machine)?.phase === "asleep" && room(state) >= 1;
}

/** The bot that matters least right now: idle, the longest so, then lingering. Never busy, watched, waking, suspending,
 * or one with no report yet. With `of`, only that account's bots, and when `of.watched` also one watched only because
 * someone looked at it (never one with work due), the least recently looked at, last of all. Null when there is none. */
export function victim(state: CellState, sleep: SleepSettings, now: number, of?: { account: AccountId; watched: boolean }): MachineName | null {
  let best: { r: Resident; rank: number; at: number } | null = null;
  for (const r of state.residents.values()) {
    if (r.phase !== "running" || !r.owner || (of && r.owner.account !== of.account)) continue;
    const s = stands(r, sleep, now);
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

/** Apply a Desk's report. Dropped when its generation is not the resident's or its seq is not above the last. */
export function reported(state: CellState, machine: MachineName, report: LivenessReport, now: number): { state: CellState; dropped: boolean } {
  const resident = state.residents.get(machine);
  if (!resident || report.generation !== resident.generation || (resident.report && report.seq <= resident.report.seq) || resident.phase === "asleep" || resident.phase === "suspending") {
    return { state, dropped: true };
  }
  const next: Resident = {
    ...upFor(resident, foremost(resident.awakeFor, usedFor(resident, report)), now),
    ...(resident.phase === "waking" ? { phase: "running", since: now } : {}),
    report,
    idleSince: report.busy.length ? null : (resident.idleSince ?? Math.min(now, report.firstAttemptAt ?? now)),
  };
  return { state: withResident(state, next), dropped: false };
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
  if (after.awakeFor === "visitor") return null;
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

/** When an idle bot may sleep. With nobody there it sleeps at once, if it can: what it was awake for is done. One up for
 * a visitor is its provider's to put to sleep, which alone sees them go, until visits are over. */
export function sleepsAt(r: Resident, sleep: SleepSettings, updating: Updating): number {
  if (r.awakeFor === "visitor") return r.since + VISITS_MS - r.visitedMs;
  if (r.awakeFor !== "background") return idleAt(r) + sleep.idleTimeoutMs;
  return Math.max(r.report?.freezable ? idleAt(r) : idleAt(r) + sleep.idleTimeoutMs, updating.get(r.machine) ?? 0);
}

/** Whether the pool has the provider keep the machine awake, which otherwise puts one to sleep that has no request open,
 * whatever its bot is doing. */
export function keepsAwake(r: Resident, sleep: SleepSettings, updating: Updating, now: number): boolean {
  if (r.phase === "waking") return true;
  if (r.phase !== "running" || r.report === null) return false;
  return standing(r.report, sleep, now) !== "idle" || (r.awakeFor === "background" && now < (updating.get(r.machine) ?? 0));
}

/** Bots to suspend now, each to be confirmed idle at its Desk first (`MachineSink.confirmIdle`):
 *   - every idle bot whose time to sleep has come (`sleepsAt`, A7)
 *   - as many of an account's bots as its own wakes in line need
 *   - and, while fewer than `margin` slots are free, the idlest others (the safety net)
 * The longest idle go first, lingering ones last. A suspend whose confirm answers `busy` is dropped; the bot stays running. */
export function toSuspend(state: CellState, sleep: SleepSettings, margin: number, share: ShareOf, now: number, updating: Updating = new Map()): MachineName[] {
  const lingers = (r: Resident) => stands(r, sleep, now) === "lingering";
  const residents = [...state.residents.values()];
  const yielding = residents
    .filter((r) => r.phase === "running" && r.owner && yields(stands(r, sleep, now)))
    .sort((a, b) => Number(lingers(a)) - Number(lingers(b)) || idleAt(a) - idleAt(b) || a.machine.localeCompare(b.machine));
  const chosen = new Set(yielding.filter((r) => !lingers(r) && now >= sleepsAt(r, sleep, updating)));
  const take = (from: Resident[], count: number) => {
    for (const r of from.filter((r) => !chosen.has(r)).slice(0, Math.max(0, count))) chosen.add(r);
  };
  const inLine = state.waiting.map((w) => state.residents.get(w.machine)?.owner?.account);
  for (const account of new Set(inLine)) {
    if (!account) continue;
    const own = residents.filter((r) => r.owner?.account === account);
    const going = own.filter((r) => r.phase === "suspending" || chosen.has(r)).length;
    const wakes = inLine.filter((a) => a === account).length;
    take(yielding.filter((r) => own.includes(r)), accountAwake(state, account) + wakes - share(account) - going);
  }
  take(yielding, margin - room(state) - chosen.size);
  return yielding.filter((r) => chosen.has(r)).map((r) => r.machine);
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

/** The machine sleeps, so its slot is free for the line. `stoppedAt` is when it did, if that was before `now`. */
export function suspended(state: CellState, machine: MachineName, now: number, stoppedAt = now): CellState {
  const r = state.residents.get(machine);
  return r ? withResident(state, { ...r, phase: "asleep", report: null, idleSince: null, since: now, visitedMs: visited(r, stoppedAt) }) : state;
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
  if (state.waiting.length || room(state) <= margin) return null;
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

/** A machine gone from the cell for good (its bot deleted): its slot and its place in line are free. */
export function left(state: CellState, machine: MachineName): CellState {
  const residents = new Map(state.residents);
  residents.delete(machine);
  return unlined({ ...state, residents }, machine);
}

/** Nothing waits for the machine any more. */
export function unlined(state: CellState, machine: MachineName): CellState {
  return { ...state, waiting: state.waiting.filter((w) => w.machine !== machine) };
}

/** Whether a machine started with no wake of the pool's: after it fell asleep, or after it was found running with nobody
 * of its account there. The provider holds a request that meets a machine falling asleep and starts it for that as soon
 * as it sleeps, sooner than its answer to the suspend gets here. */
function startedAlone(r: Resident, { startedAt }: Listed): boolean {
  if (r.phase === "asleep") return r.since > 0 && startedAt > r.since - ANSWERED_MS;
  return r.phase === "running" && (r.awakeFor === "visitor" || r.awakeFor === "pool") && startedAt > r.since;
}

/** When a machine that no longer runs stopped. One still falling asleep says nothing of it yet. */
function stoppedAt(seen: Listed | undefined, now: number): number {
  return seen && seen.changedAt > seen.startedAt ? Math.min(now, seen.changedAt) : now;
}

/** Bring the pool's belief to what the provider lists (`Occupancy`, whose own count wins for `occupied` when higher,
 * since Fly's limit is soft under races): machines it thought running that are not become asleep, their slots free;
 * machines running that it thought asleep become running with no report (counted busy until their Desk reports), for a
 * visitor when they show a page to anyone and started by themselves. A resident whose phase began within `SETTLE_MS` is
 * left alone otherwise. `ended` is each awake stretch that is over, and when: a visit that another followed before the
 * pool looked again ended by its last look, `lookedAt`. */
export function reconcile(state: CellState, occupancy: Occupancy, now: number, lookedAt = 0): {
  state: CellState;
  ended: { machine: MachineName; generation: Generation; at: number }[];
  drift: number;
} {
  const ended: { machine: MachineName; generation: Generation; at: number }[] = [];
  let next = state;
  for (const r of state.residents.values()) {
    const seen = occupancy.machines.get(r.machine);
    const runs = seen?.running ?? false;
    const byVisitor = runs && seen!.pages.length > 0 && startedAlone(r, seen!);
    if (!byVisitor && now - r.since < SETTLE_MS[r.phase]) continue;
    if (runs && (byVisitor || r.phase === "asleep" || r.phase === "suspending")) {
      if (r.phase === "running") ended.push({ machine: r.machine, generation: r.generation, at: lookedAt });
      next = withResident(next, {
        ...r, phase: "running", generation: r.generation + 1, report: null, idleSince: null, restartable: false, visitedMs: visited(r, lookedAt),
        ...(byVisitor ? { since: seen!.startedAt, awakeFor: "visitor" } : { since: now, awakeFor: "pool" }),
      });
    } else if (!runs && r.phase !== "asleep") {
      const at = Math.max(r.since, stoppedAt(seen, now));
      ended.push({ machine: r.machine, generation: r.generation, at });
      next = suspended(next, r.machine, now, at);
    }
  }
  const own = occupied({ ...next, strays: 0 });
  next = { ...next, strays: Math.max(0, occupancy.running - own), providerLimit: occupancy.runningLimit > 0 ? occupancy.runningLimit : next.providerLimit };
  return { state: next, ended, drift: occupancy.running - own };
}

/** The provider refused a wake `admit` let go (its cell was full after all): the machine holds no slot and goes to
 * the head of the line, which it would have led, so the next free slot is its. */
export function refused(state: CellState, machine: MachineName, why: WakeReason, warm: string | null, now: number): CellState {
  const r = state.residents.get(machine);
  if (!r) return state;
  const next = withResident(state, { ...r, phase: "asleep", report: null, idleSince: null, since: now });
  return { ...next, waiting: [{ machine, why, warm, at: now }, ...next.waiting.filter((w) => w.machine !== machine)] };
}

/** How much later than the machine slept the answer to its suspend may come. No machine is up for so short a time. */
const ANSWERED_MS = 1_000;

/** Past any suspend still under way, or any wake that waits for one, and for the rest past the list's own delay. */
export const SETTLE_MS: Record<Resident["phase"], number> = { asleep: 15_000, waking: 60_000, running: 15_000, suspending: 60_000 };

/** How often the pool reads a cell's provider: often while any machine there is awake (its truth decides who waits,
 * and it bounds how late an awake stretch's end is recorded) or a wake waits, rarely otherwise. */
export function reconcileEveryMs(state: CellState): number {
  if (state.waiting.length) return RECONCILE_AWAKE_MS;
  for (const r of state.residents.values()) if (r.phase !== "asleep") return RECONCILE_AWAKE_MS;
  return RECONCILE_ASLEEP_MS;
}

/** Spares to fork now. */
export function sparesToMake(cell: CellLoad): number {
  return takesBots(cell) ? Math.max(0, cell.settings.spares - cell.spares) : 0;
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

/** How long visitors alone may have a machine up after its bot shared a page. A tab left open on a page with a live
 * connection would have it up for good, and its account could do nothing about it. */
export const VISITS_MS = 60 * 60_000;

/** What of a machine's reasons to be busy is the bot's own work. The rest is the box's own upkeep. */
const WORK = ["turn", "session", "land", "check"];
/** How long a machine takes to start, and to fall asleep, when all is well. What it takes beyond that is not the account's
 * to pay. */
export const STARTING_MS = 10_000;
export const FALLING_ASLEEP_MS = 10_000;

/** How far ahead the keep-awake lease is set; the pool renews it before it lapses. */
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
  return FOREMOST[Math.min(FOREMOST.indexOf(a), FOREMOST.indexOf(b))]!;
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
export function advanced(state: CellState, share: ShareOf, now: number): { state: CellState; admitted: Admitted[] } {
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
      !(account !== null && accountAwake(next, account) >= share(account)) &&
      hasSlotFor(next, r);
    if (!canRun) {
      kept.push(w);
      if (account !== null) held.add(account);
      continue;
    }
    const generation = r.generation + 1;
    next = withResident(next, { ...r, phase: "waking", generation, report: null, idleSince: null, since: now, restartable: false, awakeFor: wokenFor(w.why) });
    admitted.push({ machine: r.machine, generation, why: w.why, warm: w.warm });
  }
  return { state: { ...next, waiting: kept }, admitted };
}
