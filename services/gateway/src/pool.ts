// The pool's rules, all pure: the runtime settings, where a new bot goes, who gets a running slot, who gives one up,
// when a bot sleeps, and when the pool must grow. machinepool.ts holds the state and calls these; nothing here does
// I/O, so A26's specs run against a fake provider with a limit of 2 and no Durable Object.
//
// No overcommit (plan.md Decisions): a cell holds at most as many bots as it can run at once. Its bots and its spares
// never exceed its running limit, so in normal operation every wake finds a slot and nothing is evicted. A template
// takes no slot: forking from it does not wake it (research.md, template prototype); only a rebuild of the template
// (a checkpoint wakes it) takes one, for its length, through `admit` like any wake. Eviction below is the safety net for a fill line set above the limit or a
// provider whose soft limit misbehaves.
import type { AccountId, BotId } from "./identity";
import type { CellId, Generation, LivenessReport, MachineName, Occupancy, ProviderId, WakeReason } from "./machine";

/** One cell's numbers, each changed from the admin page at runtime with no deploy. When the provider raises a limit
 * the owner edits `runningLimit` and `fillLine`, and placement follows at once. */
export interface CellSettings {
  /** What the provider lets run at once (measured: 10 for a Fly organization, though Fly documents 100). */
  runningLimit: number;
  /** The most bots the cell takes; spares count against it. Equal to `runningLimit` by default, never above it. */
  fillLine: number;
  /** Forked, booted-once, suspended machines kept ready for the next Create, so a new bot skips the fork (A1). */
  spares: number;
  /** `draining` takes no new bots and keeps its residents; `retired` once it has none. */
  state: "open" | "draining" | "retired";
}

/** The pool's own numbers. */
export interface PoolSettings {
  /** Free slots each cell keeps: when fewer are free, the idlest bot is suspended ahead of need, because suspending at
   * the moment of a wake measured 4-5 s against 1.9 s with a slot free (A2, A26). */
  freeSlotMargin: number;
  /** Registered cells with no bots, kept so passing every fill line moves new bots there at once. */
  standby: number;
  /** Pool-wide share of running slots in use at peak that alerts the owner (the pool keeps 30% headroom). */
  alertAt: number;
  /** Fly's Linked Organizations per billing organization; the pool alerts before a billing parent runs out. */
  linkedCap: number;
}

/** When a bot sleeps. */
export interface SleepSettings {
  /** How long a bot stays awake after it became idle (no work, not watched) before the pool suspends it. */
  idleTimeoutMs: number;
  /** A bot a person interacted with this recently is watched: kept awake and never evicted. */
  watchWindowMs: number;
  /** How far ahead of a routine's due time its machine is woken, so the run starts on time (A6). */
  prewakeMs: number;
}

export interface Settings {
  pool: PoolSettings;
  sleep: SleepSettings;
  /** A cell registered without settings of its own starts from these. */
  cellDefaults: CellSettings;
}

/** From what was measured (research.md; plan.md Decisions): limit 10, fill line 10, margin 1, one standby, alert at
 * 70%, cap 100, idle 10 s, watch 5 minutes. */
export const DEFAULT_SETTINGS: Settings = {
  pool: { freeSlotMargin: 1, standby: 1, alertAt: 0.7, linkedCap: 100 },
  sleep: { idleTimeoutMs: 10_000, watchWindowMs: 5 * 60_000, prewakeMs: 15_000 },
  cellDefaults: { runningLimit: 10, fillLine: 10, spares: 1, state: "open" },
};

/** Why a settings change is refused, or []: a fill line above `runningLimit` (that would be overcommit), a negative number, a margin at or above a cell's limit, a watch window under a minute. */
export function settingsProblems(settings: Settings, cells: readonly { cell: CellId; settings: CellSettings }[]): string[] {
  const problems: string[] = [];
  const numbers: [string, number][] = [
    ...Object.entries(settings.pool).map(([k, v]) => [`pool.${k}`, v] as [string, number]),
    ...Object.entries(settings.sleep).map(([k, v]) => [`sleep.${k}`, v] as [string, number]),
  ];
  const all = [{ cell: "defaults", settings: settings.cellDefaults }, ...cells];
  for (const { cell, settings: c } of all) {
    numbers.push([`${cell}.runningLimit`, c.runningLimit], [`${cell}.fillLine`, c.fillLine], [`${cell}.spares`, c.spares]);
    if (c.fillLine > c.runningLimit) problems.push(`${cell}: the fill line ${c.fillLine} is above the running limit ${c.runningLimit}, which would overcommit.`);
    if (settings.pool.freeSlotMargin >= c.runningLimit) problems.push(`${cell}: a free-slot margin of ${settings.pool.freeSlotMargin} leaves no slot to run in (limit ${c.runningLimit}).`);
  }
  for (const [name, value] of numbers) if (!Number.isFinite(value) || value < 0) problems.push(`${name} must be a number of 0 or more.`);
  if (settings.sleep.watchWindowMs < 60_000) problems.push("The watch window must be at least a minute.");
  return problems;
}

/** The most machines (bots and spares) a cell may hold: its fill line, never more than it can run at once.
 *
 *   min(fillLine, runningLimit) */
export function room(settings: CellSettings): number {
  return Math.min(settings.fillLine, settings.runningLimit);
}

/** One cell as placement sees it. `residents` counts the bots that live there whether they run or sleep, so an empty
 * cell and one whose bots all sleep are told apart; `running` counts machines holding a slot now. */
export interface CellLoad {
  provider: ProviderId;
  cell: CellId;
  settings: CellSettings;
  residents: number;
  spares: number;
  running: number;
  /** Highest running count over the last 7 days. */
  peakRunning: number;
  billedBy: string;
  registeredAt: number;
}

/** A cell with no bots, held back for when every other cell is full. Derived, never stored, so it cannot disagree
 * with the residents it is computed from. */
export function isStandby(cell: CellLoad): boolean {
  return cell.settings.state === "open" && cell.residents === 0;
}

/** The cell a new bot goes to. One decider calls this (the pool object), synchronously, and records the claim before
 * any await, so two creates at once can never both take a cell's last place.
 *
 *   open, not standby, residents + spares (less a spare it would claim) < room   -> the most headroom, ties by name
 *   else an open standby                                                         -> the oldest registered
 *   else                                                                         -> null: the create waits in line
 *                                                                                   ("starting in a moment") */
export function place(cells: readonly CellLoad[]): CellLoad | null {
  const open = cells.filter((c) => c.settings.state === "open");
  const headroom = (c: CellLoad) => room(c.settings) - (c.residents + c.spares - (c.spares > 0 ? 1 : 0));
  const fits = open.filter((c) => !isStandby(c) && headroom(c) > 0);
  if (fits.length) return [...fits].sort((a, b) => headroom(b) - headroom(a) || a.cell.localeCompare(b.cell))[0]!;
  const standbys = open.filter(isStandby).sort((a, b) => a.registeredAt - b.registeredAt || a.cell.localeCompare(b.cell));
  return standbys[0] ?? null;
}

/** What the pool must do to keep growing ahead of need, and what to tell the owner.
 *
 *   standby cells < settings.standby        -> grow: ask the provider (`MachineProvider.grow`); Sprites answers
 *                                              `owner`, so the alert asks the owner to register the next standby
 *   pool-wide peakRunning / Σ runningLimit >= alertAt -> alert with the numbers
 *   cells billed by one parent >= linkedCap - standby -> alert: that billing organization is nearly out of links
 * The same alert is not repeated within a day (the caller keeps the last one sent). */
export function expansion(cells: readonly CellLoad[], settings: PoolSettings): { grow: number; alerts: string[] } {
  const alerts: string[] = [];
  const live = cells.filter((c) => c.settings.state !== "retired");
  const grow = Math.max(0, settings.standby - live.filter(isStandby).length);
  const limit = live.reduce((sum, c) => sum + c.settings.runningLimit, 0);
  const peak = live.reduce((sum, c) => sum + c.peakRunning, 0);
  if (limit > 0 && peak / limit >= settings.alertAt) {
    alerts.push(`Peak running was ${peak} of ${limit} slots (${Math.round((peak / limit) * 100)}%), at or above the ${Math.round(settings.alertAt * 100)}% alert line.`);
  }
  const byParent = new Map<string, number>();
  for (const c of live) byParent.set(c.billedBy, (byParent.get(c.billedBy) ?? 0) + 1);
  for (const [parent, count] of [...byParent].sort()) {
    if (count >= settings.linkedCap - settings.standby) alerts.push(`${parent} bills ${count} cells of its ${settings.linkedCap} linked organizations.`);
  }
  return { grow, alerts };
}

/** How a running bot stands, as the pool decides it from the Desk's last report and its own settings. */
export type Standing = "busy" | "watched" | "idle";

/** busy when the report names work; watched when `interactedAt` is within the watch window or `workDueAt` is within
 * the prewake; otherwise idle. Pure, and the only place the watch window is applied. */
export function standing(report: LivenessReport | null, sleep: SleepSettings, now: number): Standing {
  if (!report || report.busy.length) return "busy";
  if (report.interactedAt !== null && now - report.interactedAt < sleep.watchWindowMs) return "watched";
  if (report.workDueAt !== null && report.workDueAt - now <= sleep.prewakeMs) return "watched";
  return "idle";
}

/** When a running bot's standing changes by time alone (its watch window lapses, a due time comes into the prewake),
 * so the pool's alarm wakes for it. Null when only a new report can change it. */
export function standingChangesAt(report: LivenessReport | null, sleep: SleepSettings, now: number): number | null {
  if (!report || report.busy.length) return null;
  const times = [
    report.interactedAt === null ? null : report.interactedAt + sleep.watchWindowMs,
    report.workDueAt === null ? null : report.workDueAt - sleep.prewakeMs,
  ].filter((t): t is number => t !== null && t > now);
  return times.length ? Math.min(...times) : null;
}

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
  /** When it last became idle, for the victim order and the idle timeout; null while busy or watched. */
  idleSince: number | null;
  since: number;
}

export interface CellState {
  settings: CellSettings;
  residents: ReadonlyMap<MachineName, Resident>;
  /** Wakes waiting for a slot, in order: a turn or an event ahead of an intent, else first come first served. A
   * machine is in it at most once; a later, more urgent reason moves it up, never back. */
  waiting: readonly { machine: MachineName; why: WakeReason; warm: string | null; at: number }[];
  /** Machines the provider ran here at the last reconcile that the pool does not hold as running (a stray, or one
   * started outside the pool): they take slots all the same. */
  strays?: number;
  /** The provider's own running limit at the last reconcile, which caps the setting: a cell set above what its
   * provider allows would otherwise be overcommitted. */
  providerLimit?: number;
}

/** How many of the cell's machines may run at once. */
export function runningLimit(state: CellState): number {
  return Math.min(state.settings.runningLimit, state.providerLimit ?? Number.POSITIVE_INFINITY);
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
  /** Every slot is busy, watched, waking, or suspending. */
  | { kind: "wait"; ahead: number };

/** Decide one wake. The only function that hands out a slot.
 *
 *   resident waking or running            -> already
 *   others waiting ahead of it            -> wait            (a wake never overtakes the line)
 *   occupied < runningLimit               -> go              (phase := waking, generation + 1)
 *   else victim(state) exists             -> go, evict       (victim := suspending; it is still fenced at its Desk)
 *   else                                  -> wait            (into `waiting`, by urgency, unless already there)
 *
 * Calling it again for the same machine returns `already` or its unchanged place in line. */
export function admit(state: CellState, machine: MachineName, why: WakeReason, warm: string | null, sleep: SleepSettings, now: number): { state: CellState; admission: Admission } {
  const resident = state.residents.get(machine);
  if (!resident) throw new Error(`${machine} is not a resident of this cell`);
  if (resident.phase === "waking" || resident.phase === "running") return { state, admission: { kind: "already" } };
  const queued = state.waiting.findIndex((w) => w.machine === machine);
  if (queued >= 0 || state.waiting.length || resident.phase === "suspending") return line(state, machine, why, warm, now);
  if (occupied(state) < runningLimit(state)) {
    const generation = resident.generation + 1;
    return { state: withResident(state, { ...resident, phase: "waking", generation, report: null, idleSince: null, since: now }), admission: { kind: "go", generation, evict: null } };
  }
  const evict = victim(state, sleep, now);
  if (evict === null) return line(state, machine, why, warm, now);
  const fenced = state.residents.get(evict)!;
  const generation = resident.generation + 1;
  const next = withResident(withResident(state, { ...fenced, phase: "suspending", since: now }), { ...resident, phase: "waking", generation, report: null, idleSince: null, since: now });
  return { state: next, admission: { kind: "go", generation, evict } };
}

/** The bot that matters least right now: idle, the longest so. Never busy, watched, waking, suspending, or one with
 * no report yet. Null when there is none. */
export function victim(state: CellState, sleep: SleepSettings, now: number): MachineName | null {
  let best: Resident | null = null;
  for (const r of state.residents.values()) {
    if (r.phase !== "running" || !r.owner || standing(r.report, sleep, now) !== "idle") continue;
    if (!best || idleAt(r) < idleAt(best) || (idleAt(r) === idleAt(best) && r.machine < best.machine)) best = r;
  }
  return best?.machine ?? null;
}

/** Apply a Desk's report. Dropped when its generation is not the resident's or its seq is not above the last.
 * `hold` is the keep-awake lease to set: until a while ahead for busy or watched, null to release for idle. */
export function reported(state: CellState, machine: MachineName, report: LivenessReport, sleep: SleepSettings, now: number): { state: CellState; hold: number | null; dropped: boolean } {
  const resident = state.residents.get(machine);
  if (!resident || report.generation !== resident.generation || (resident.report && report.seq <= resident.report.seq) || resident.phase === "asleep") {
    return { state, hold: null, dropped: true };
  }
  const standingNow = standing(report, sleep, now);
  const idle = standingNow === "idle";
  const next: Resident = {
    ...resident,
    phase: resident.phase === "waking" ? "running" : resident.phase,
    report,
    idleSince: idle ? (resident.idleSince ?? now) : null,
  };
  return { state: withResident(state, next), hold: idle ? null : now + HOLD_MS, dropped: false };
}

/** Bots to suspend now, each to be confirmed idle at its Desk first (`MachineSink.confirmIdle`):
 *   - every idle bot whose idle time passed `sleep.idleTimeoutMs` (A7)
 *   - and, while fewer than `margin` slots are free, the idlest others (the safety net)
 * Oldest idle first. A suspend whose confirm answers `busy` is dropped; the bot stays running. */
export function toSuspend(state: CellState, sleep: SleepSettings, margin: number, now: number): MachineName[] {
  const idle = [...state.residents.values()]
    .filter((r) => r.phase === "running" && r.owner && standing(r.report, sleep, now) === "idle")
    .sort((a, b) => idleAt(a) - idleAt(b) || a.machine.localeCompare(b.machine));
  const chosen = idle.filter((r) => now - idleAt(r) >= sleep.idleTimeoutMs).map((r) => r.machine);
  let free = runningLimit(state) - occupied(state) + chosen.length;
  for (const r of idle) {
    if (free >= margin) break;
    if (chosen.includes(r.machine)) continue;
    chosen.push(r.machine);
    free++;
  }
  return idle.map((r) => r.machine).filter((m) => chosen.includes(m));
}

/** A suspend completed: the slot frees and goes to the head of `waiting`, whose machine the caller wakes. */
/** A wake let out of the line, with what it was asked for. */
export interface Admitted {
  machine: MachineName;
  generation: Generation;
  why: WakeReason;
  warm: string | null;
}

export function suspended(state: CellState, machine: MachineName, now: number): { state: CellState; admitted: Admitted | null } {
  const resident = state.residents.get(machine);
  if (!resident) return { state, admitted: null };
  const asleep = withResident(state, { ...resident, phase: "asleep", report: null, idleSince: null, since: now });
  const [next, admitted] = admitWaiters(asleep, occupied(asleep), now);
  return { state: next, admitted: admitted[0] ?? null };
}

/** A machine gone from the cell for good (its bot deleted): its slot and its place in line free, and the line moves up. */
export function left(state: CellState, machine: MachineName, now: number): { state: CellState; admitted: Admitted[] } {
  if (!state.residents.has(machine)) return { state, admitted: [] };
  const residents = new Map(state.residents);
  residents.delete(machine);
  const gone = { ...state, residents, waiting: state.waiting.filter((w) => w.machine !== machine) };
  const [next, admitted] = admitWaiters(gone, occupied(gone), now);
  return { state: next, admitted };
}

/** Bring the pool's belief to what the provider reports running (`Occupancy`: its names, and its own count, which wins
 * for `occupied` when higher, since Fly's limit is soft under races): machines it thought running that are not become
 * asleep (freeing slots, admitting waiters in order); machines running that it thought asleep become running with
 * no report (counted busy until their Desk reports). A `waking` resident younger than WAKE_SETTLE_MS is left alone.
 * `observed` is what the meter records: each machine seen running, and each awake stretch that ended. */
export function reconcile(state: CellState, occupancy: Occupancy, now: number): {
  state: CellState;
  admitted: Admitted[];
  ended: { machine: MachineName; generation: Generation; at: number }[];
  drift: number;
} {
  const running = new Set(occupancy.names);
  const ended: { machine: MachineName; generation: Generation; at: number }[] = [];
  let next = state;
  for (const r of state.residents.values()) {
    const seen = running.has(r.machine);
    if (seen && r.phase === "asleep") {
      next = withResident(next, { ...r, phase: "running", generation: r.generation + 1, report: null, idleSince: null, since: now });
    } else if (!seen && (r.phase === "running" || r.phase === "suspending" || (r.phase === "waking" && now - r.since >= WAKE_SETTLE_MS))) {
      ended.push({ machine: r.machine, generation: r.generation, at: now });
      next = withResident(next, { ...r, phase: "asleep", report: null, idleSince: null, since: now });
    }
  }
  const own = occupied({ ...next, strays: 0 });
  next = { ...next, strays: Math.max(0, occupancy.running - own), providerLimit: occupancy.runningLimit > 0 ? occupancy.runningLimit : next.providerLimit };
  const [admittedState, admitted] = admitWaiters(next, occupied(next), now);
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

export const WAKE_SETTLE_MS = 15_000;

/** How often the pool reads a cell's provider: often while any machine there is awake (its truth decides who waits,
 * and it bounds how late an awake stretch's end is recorded), rarely otherwise. */
export function reconcileEveryMs(state: CellState): number {
  for (const r of state.residents.values()) if (r.phase !== "asleep") return RECONCILE_AWAKE_MS;
  return RECONCILE_ASLEEP_MS;
}

/** Spares to fork now: the cell's `spares` setting, while residents + spares stay within `room`. None in a standby
 * cell, which holds nothing until placement moves into it. */
export function sparesToMake(cell: CellLoad): number {
  if (cell.settings.state !== "open" || isStandby(cell)) return 0;
  return Math.max(0, Math.min(cell.settings.spares - cell.spares, room(cell.settings) - cell.residents - cell.spares));
}

/** How far ahead the keep-awake lease is set for a busy or watched bot; the pool renews it before it lapses. */
export const HOLD_MS = 10 * 60_000;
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

/** A turn, an event, a create, a terminal or a routine outranks a mere intent. */
function urgent(why: WakeReason): boolean {
  return why !== "intent";
}

function line(state: CellState, machine: MachineName, why: WakeReason, warm: string | null, now: number): { state: CellState; admission: Admission } {
  const at = state.waiting.findIndex((w) => w.machine === machine);
  const existing = at >= 0 ? state.waiting[at]! : null;
  if (existing && (urgent(existing.why) || !urgent(why))) return { state, admission: { kind: "wait", ahead: at } };
  const rest = state.waiting.filter((w) => w.machine !== machine);
  const entry = { machine, why, warm: warm ?? existing?.warm ?? null, at: existing?.at ?? now };
  const place = urgent(why) ? rest.findIndex((w) => !urgent(w.why)) : -1;
  const waiting = place < 0 ? [...rest, entry] : [...rest.slice(0, place), entry, ...rest.slice(place)];
  return { state: { ...state, waiting }, admission: { kind: "wait", ahead: waiting.indexOf(entry) } };
}

/** Admit the head of the line into each free slot, `inUse` counting the slots taken now. */
function admitWaiters(state: CellState, inUse: number, now: number): [CellState, Admitted[]] {
  const admitted: Admitted[] = [];
  let next = state;
  let used = inUse;
  while (used < runningLimit(next) && next.waiting.length) {
    const [head, ...rest] = next.waiting;
    next = { ...next, waiting: rest };
    const r = next.residents.get(head!.machine);
    if (!r || r.phase === "running" || r.phase === "waking") continue;
    if (r.phase === "suspending") {
      next = { ...next, waiting: [head!, ...rest] };
      break;
    }
    const generation = r.generation + 1;
    next = withResident(next, { ...r, phase: "waking", generation, report: null, idleSince: null, since: now });
    admitted.push({ machine: r.machine, generation, why: head!.why, warm: head!.warm });
    used++;
  }
  return [next, admitted];
}
