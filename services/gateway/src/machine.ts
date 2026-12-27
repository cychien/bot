// Machines: where a bot lives. Imports only identity types, so the Desk speaks these without the gateway's code.
//
// Two interfaces, one above the other:
//
//   MachineContract   what the Desk calls (make, wake, report, destroy). It hides placement, capacity, eviction, the
//                     wait queue, the doorbell, the keep-awake lease, provider tokens, and the meter's reservations. A
//                     caller cannot get "full" back: capacity is only ever "starting in a moment".
//   MachineProvider   what a provider implements (Sprites today; a user's own computer or E2B later; a fake in tests).
//                     It does single-machine verbs and knows nothing of accounts, the pool, or other machines (A22).
//
// The pool between them (pool.ts rules, machinepool.ts state) is written once against MachineProvider.
//
// Authority over sleep and billing is outside the machine. The box reports what it is doing, as information; the Desk
// turns that and what only it knows (turns queued, the last time a person touched the bot) into a `LivenessReport`;
// the pool alone decides who holds the provider's keep-awake lease, who is suspended, and how long a bot was awake,
// from those reports and from what the provider itself says is running.
import type { AccountId, BotId, Identity } from "./identity";

export type ProviderId = string;
/** A provider's capacity domain: machines in one cell share one running limit. For Sprites, a Fly organization. */
export type CellId = string;
/** The machine's name at its provider, unique in the pool. Random (`m` + 12 base32), never derived from the bot: a
 * machine can be forked before its bot exists (a spare), and a later move of a bot to another cell (out of scope for
 * v1, in the backlog) stays possible. */
export type MachineName = string;

/** Where a bot lives. Chosen at create time and stored on the bot's row in the Desk, because its disk is there. */
export interface MachineRef {
  provider: ProviderId;
  cell: CellId;
  name: MachineName;
  /** The machine's own HTTPS origin, derived by the provider from (cell, name) when the machine was made, never taken
   * from the machine. A box's hello must name exactly this origin (chat model.ts `helloProblem`). */
  origin: string;
}

export type MachineStatus = "running" | "suspended" | "stopped" | "failed" | "missing";

export interface ExecResult {
  exit: number;
  stdout: string;
  stderr: string;
}

/** A provider refused for capacity. Never shown to a user: the pool corrects its count and queues the wake. */
export interface CellFull {
  full: true;
  limit: number;
}

export interface CellInfo {
  cell: CellId;
  /** Every cell has its own template: checkpoints, forks and images are scoped to one Fly organization. */
  /** What the provider lets run at once, as its API reports it; null when it does not say. Bots run in this, less the
   * cell's reserve, and the pool reads it again at every reconcile. */
  runningLimit: number | null;
  template: string;
}

/** One machine as its provider lists it. */
export interface Listed {
  /** True as soon as a start begins. */
  running: boolean;
  /** When its last start was done, by the provider's clock. */
  startedAt: number;
  /** When it last changed: after `startedAt` for one that sleeps, once it has fallen asleep. */
  changedAt: number;
  /** The services with a page that anyone may open, and starts it so when it sleeps. */
  pages: readonly string[];
}

/** A cell as its provider lists it, with its own count of what runs there (for Sprites `GET /v1/sprites` answers
 * `org: { running, warm, cold, running_limit }` beside the list). The pool reconciles its own count against this. */
export interface Occupancy {
  machines: ReadonlyMap<MachineName, Listed>;
  running: number;
  runningLimit: number;
}

/** What a machine cost in the minute from `at`, in US dollars. One that sleeps still costs some disk. */
export interface MinuteCost {
  at: number;
  cpu: number;
  memory: number;
  disk: number;
  /** How many bytes its own disk held. */
  storedBytes: number;
}

/** One machine provider. Every verb is safe to repeat: a wake of a running machine is a no-op, a suspend or destroy of
 * one already there succeeds. One contract suite proves an implementation. */
export interface MachineProvider {
  readonly id: ProviderId;
  cell(cell: CellId): Promise<CellInfo>;
  /** A new machine from the cell's own template. Takes no running slot and does not wake the template; the machine
   * comes back cold, so its first wake pays a cold boot. Refused when the provider placed it in another cell, and with
   * MachineNameTaken when a machine already has the name. */
  create(cell: CellId, name: MachineName): Promise<MachineRef>;
  /** Rebuild the cell's template (a new checkpoint). Wakes the template, so the pool admits it like a wake first and
   * frees the slot when this returns. */
  rebuildTemplate(cell: CellId): Promise<CellInfo>;
  /** Makes the machine run and answers once it accepted a request (for Sprites: the doorbell POST, whose inbound
   * traffic also resets the idle timeout). `body` reaches the box's doorbell. */
  wake(machine: MachineRef, body: string): Promise<{ woke: true } | CellFull>;
  /** Hold the machine awake until `until` with no traffic (the provider's keep-awake lease), or release it (null).
   * Held only by the pool: the box holds none, so nothing on the machine decides that it stays awake. */
  keepAwake(machine: MachineRef, until: number | null): Promise<void>;
  /** Returns once the machine is suspended: its slot is free only then (research.md, capacity prototype). */
  suspend(machine: MachineRef): Promise<void>;
  /** Keeps only the disk of a machine asleep since then, so its next wake starts it anew, on whichever host has room.
   * False, and nothing done, if anything woke it since. */
  stop(machine: MachineRef, asleepSince: number): Promise<boolean>;
  destroy(machine: MachineRef): Promise<void>;
  exec(machine: MachineRef, argv: string[], env: Record<string, string>, timeoutMs: number): Promise<ExecResult>;
  writeFile(machine: MachineRef, path: string, content: Uint8Array, mode: number): Promise<void>;
  /** Nobody can open the service's page any more, so no visit to it starts the machine. */
  closePage(machine: MachineRef, service: string): Promise<void>;
  status(machine: MachineRef): Promise<MachineStatus>;
  /** Every machine of the cell and the provider's own count: what the pool's count is reconciled against, and the
   * meter's evidence. */
  occupancy(cell: CellId): Promise<Occupancy>;
  /** What each machine of the cell cost between two whole minutes, deleted ones included. Wakes none. Final once `to`
   * is three hours past. */
  costs(cell: CellId, from: number, to: number): Promise<Map<MachineName, MinuteCost[]>>;
}

/** A provider as the Create form offers it to one account. */
export interface MachineOption {
  provider: ProviderId;
  name: string;
  /** How many of the account's bots there run at once. */
  perAccount: number;
  /** False when no cell of the provider takes new bots, out of stock, or when the account has all its plan allows. */
  available: boolean;
  /** How many bots that is, once it has them. */
  botLimit?: number;
}

/** Fly Sprites, the first machine provider. */
export const SPRITES = "sprites";

/** A create refused because a machine the pool may not take over already has the name. */
export class MachineNameTaken extends Error {
  constructor(name: MachineName) {
    super(`A machine named ${name} already exists.`);
  }
}

/** A create refused because no cell of the provider takes new bots. */
export const OUT_OF_STOCK = "out_of_stock";

export const noMoreBots = (limit: number) => `Your plan has room for ${limit} bots. Delete one to make another.`;

/** Where a new bot's machine went, or why it went nowhere. */
export type Placed = { machine: MachineRef } | { error: string; code?: typeof OUT_OF_STOCK };

/** Why a wake is asked; decides the line's order (a turn outranks an intent), who pays, and the log line. `move` is the
 * pool's own, to start a machine on another host. */
export type WakeReason = "message" | "intent" | "automation" | "event" | "terminal" | "create" | "move";

/** Each time the pool admits a machine to run, its generation rises. Every report and every fence names the
 * generation it is about, so a report about an earlier awake stretch can never hold or free a later one. */
export type Generation = number;

/** What the Desk shows for a wake. There is no error for capacity: `queued` starts on its own once it can run. */
export type WakeAnswer =
  /** It was running; the doorbell was rung so its box dials the Desk. */
  | { kind: "awake"; generation: Generation }
  /** A slot was taken and the doorbell rung; its box dials the Desk next. */
  | { kind: "waking"; generation: Generation }
  /** It wakes at the first slot it can take, in order, with no further call; the Desk hears `admitted` on its
   * `MachineSink`. `behind: "account"`: `share` of the account's own bots are running, and one of them must sleep
   * first. `cell` (or absent, from an older pool): every slot of its cell is held by a bot with work or a watcher. */
  | { kind: "queued"; ahead: number; behind?: "account" | "cell"; share?: number }
  | Paused
  | { kind: "failed"; message: string };

/** The bot stays asleep: its account has no compute time left to promise, or (`alone`) it used all it may in one go
 * with nobody there, and someone has to say that it goes on. `resetsAt`: when the plan gives time again; absent from an
 * older pool. */
export type Paused = { kind: "paused"; reason: "plan_limit"; message: string; resetsAt?: number } | { kind: "paused"; reason: "alone"; message: string; resetsAt?: undefined };

/** The Desk's facts about one awake bot, sent on every change and only then. The Desk is the one reporter per bot;
 * the pool turns these into busy, watched, or idle with its own runtime settings, so the watch window and the idle
 * timeout are one number each, in one place.
 *
 *   busy          turn, session (including background tasks and terminals) and land count as work. Startup,
 *                 maintenance and an owner who waits for its screen or a file can also keep a machine awake.
 *   interactedAt  last send, composer activity, or opening that woke the machine. A conversation left open or scrolled
 *                 is not an interaction.
 *   answeredAt    when the bot last answered a person, while a device has one of its conversations in front of one; null
 *                 when none has, and absent from an older Desk. A routine's or rule's run does not count.
 *   workDueAt     the next time the Desk knows work will start (a routine's due time); a machine that is up then stays
 *                 up for it. Null for none. */
export interface LivenessReport {
  generation: Generation;
  /** On retry, when the Desk first tried to send this change. */
  firstAttemptAt?: number;
  /** Rises with every report of a bot; a report not above the last one seen is dropped. */
  seq: number;
  busy: readonly string[];
  interactedAt: number | null;
  answeredAt?: number | null;
  workDueAt: number | null;
  /** The machine may be frozen the moment it has nothing to do. A box from before this keeps a connection open for a few
   * seconds that a freeze would break. */
  freezable?: boolean;
  /** The most compute time it may use in one go with nobody there, in ms, or null for any; absent for the default. */
  aloneMs?: number | null;
}

/** What the pool answers a report with: whether it now holds the machine's keep-awake lease. The Desk writes a turn
 * straight to the box's link only while it is held; otherwise it asks `wake` first. */
export interface Hold {
  generation: Generation;
  held: boolean;
}

/** What a new bot's machine starts with. */
export interface MachineSpec {
  name: string;
  /** The session of the bot's first words, which its box opens as it boots (A1). */
  warm: string | null;
}

export type MadeMachine =
  /** Placed, with the bot token on it and its box started; its hello tells the Desk it is ready. */
  | { kind: "made"; machine: MachineRef; generation: Generation }
  /** Placed, but its first start waits in line for a slot, as a wake would; the Desk hears `admitted` on its
   * `MachineSink` and calls again. */
  | { kind: "waiting"; ahead: number; behind?: "account" | "cell"; share?: number }
  /** Placed, but its first start waits for compute time; the Desk calls again once it hears of some (`hoursBack`). */
  | Paused
  | { error: "provider"; message: string };

export interface MachineContract {
  /** A machine for a new bot, with its bot token on it and its box started. Idempotent on `who`.
   *
   *   issueBotToken(who)
   *   pool.make(who, spec)                  -> one decider places it: a spare in the chosen cell, else a fork
   *   writeFile(token, box config) + exec(start box), through the same admission as any wake
   *
   * The token is written only to the machine; nothing else keeps it. */
  makeMachine(who: Identity, spec: MachineSpec): Promise<MadeMachine>;
  /** Wake the bot's machine, or say why not yet. Safe to call for a machine already awake (an intent prewake) and
   * safe to call twice: a queued machine keeps its place. `warm` names the session the box should have a harness
   * process ready for. */
  wake(who: Identity, machine: MachineRef, why: WakeReason, warm: string | null): Promise<WakeAnswer>;
  /** The Desk's facts about the bot (see `LivenessReport`). The pool decides from them alone, with its settings. */
  report(who: Identity, machine: MachineRef, report: LivenessReport): Promise<Hold>;
  /** Revokes the bot's token first, then destroys the machine. A machine already gone counts as destroyed. */
  destroyMachine(who: Identity, machine: MachineRef): Promise<{ ok: true } | { error: string }>;
}

/** Whether a bot may sleep, as its Desk answers the pool. `restartable`: it may, and a restart of its machine meanwhile
 * would end nothing the bot left running there. */
export type IdleAnswer = "busy" | "fenced" | "restartable";

/** What an account hears once a period of its compute hours: `most` of those its plan includes are used, or all of them,
 * and each `extra` one is charged from there on. */
export interface HoursNotice {
  kind: "most" | "extra";
  includedHours: number;
  /** What an extra hour costs and the most they may this period, in US dollars; null while there are none. */
  extra: { hourUsd: number; limitUsd: number } | null;
  resetsAt: number;
}

/** What an account hears once a period while it stores more than its plan includes. */
export interface SpaceNotice {
  bytes: number;
  includedBytes: number;
  /** From when on each GB more uses `gbDaySeconds` of compute time a day. */
  countsFrom: number;
  gbDaySeconds: number;
}

/** Why a bot's pages were closed: visitors used up what one share of a page allows, or no compute time is left. */
export type PagesClosed = "visits" | "hours";

/** What the pool tells an account's Desk without being asked. Implemented by chat's `ChatRpc`; every call is safe to
 * repeat, since the pool resends until it is answered. */
export interface MachineSink {
  /** Before the pool suspends a bot it believes idle (to free a slot, or at the end of its idle tail), the owning
   * Desk confirms it is still idle for `generation` and fences it in the same step: until the next wake, the Desk
   * sends nothing to the link and asks `wake` for new work, which then waits behind the suspend. `busy`: work or an
   * interaction arrived since the last report, so the pool leaves it running and takes another victim or none. The
   * answer takes seconds, while the machine gets ready to wake quickly. */
  confirmIdle(account: AccountId, bot: BotId, generation: Generation): Promise<IdleAnswer>;
  /** A queued wake was admitted, a bot was paused as its account has no compute time left (A20), or it was `stopped`
   * with its work unfinished because nobody could say whether there is any: the Desk rings that one again. The Desk
   * updates what devices show. */
  machineState(account: AccountId, bot: BotId, state: { kind: "admitted"; generation: Generation; why?: WakeReason } | Paused | { kind: "stopped" }): Promise<void>;
  /** The account has compute time again, bought or with a new period: its paused bots with work go on. */
  hoursBack(account: AccountId): Promise<void>;
  /** Nobody can open the pages a bot showed to anyone any more, until it shares them again. */
  pagesClosed(account: AccountId, bot: BotId, why: PagesClosed): Promise<void>;
  /** Said where `bot` works, which used the most of late. */
  hoursNotice(account: AccountId, bot: BotId, notice: HoursNotice): Promise<void>;
  /** The bot's work takes `pace` compute hours for each hour right now, far more than everyday work. */
  usesFast(account: AccountId, bot: BotId, pace: number): Promise<void>;
  /** The bots the account has, and how many bytes the files in its chats take. */
  accountData(account: AccountId): Promise<AccountData>;
  /** Said where `bot` works, whose disk takes the most. */
  spaceNotice(account: AccountId, bot: BotId, notice: SpaceNotice): Promise<void>;
}

export interface AccountData {
  bots: string[];
  filesBytes: number;
}
