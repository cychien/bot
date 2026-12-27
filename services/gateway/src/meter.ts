import type { MinuteCost } from "./machine";

export type WorkInterval = {
  bot: string;
  generation: number;
  seq: number;
  fromMs: number;
  toMs: number | null;
};

export type PlanId = "free" | "plus" | "founder";

export interface PlanLimits {
  plan: PlanId;
  name: string;
  /** Compute seconds a period includes; null is unmetered. */
  includedSeconds: number | null;
  /** How many of the account's bots may run at once; null leaves it to the machine provider. */
  running: number | null;
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** The machine cost, in US dollars, that an hour stands for when compute time is counted by cost. */
export const HOUR_USD = 0.12;

/** A period keeps the time it opened with, so a new number here reaches an account at its next period. */
export const PLANS: Readonly<Record<PlanId, PlanLimits>> = {
  free: { plan: "free", name: "Free", includedSeconds: 15 * 3600, running: 3 },
  plus: { plan: "plus", name: "Plus", includedSeconds: 120 * 3600, running: 10 },
  founder: { plan: "founder", name: "Founder", includedSeconds: null, running: null },
};

/** Add-on time, sold on Plus by the pack. */
export const PACK_SECONDS = 60 * 3600;

/** What a program that runs in the cloud counts each time, unless the bot's computer is on, which counts already. */
export const PROGRAM_RUN_MS = 1_000;
/** And once a day for each different program: Cloudflare charges $0.002 for its isolate that day, less than a minute
 * sells for. */
export const PROGRAM_DAY_MS = 60_000;

/** What Polar's products cost, for the pages that offer them. */
export const PLUS_USD = 20;
export const PACK_USD = 10;

/** The most compute time one permit holds, and how long before its end the pool renews it. */
export const PERMIT_WINDOW_MS = 15 * 60_000;
export const RENEW_BEFORE_MS = 60_000;
/** Longer than RENEW_BEFORE_MS, so a renewed permit is not due again at once. */
const SHORT_WINDOW_MS = 2 * RENEW_BEFORE_MS;
/** Less than this left counts as none. */
export const LEAST_MS = 1000;

/** How late the webhook for a renewal may be before Plus stops. */
export const RENEWAL_GRACE_MS = 3 * DAY_MS;
export const FORECAST_DAYS = 7;

export interface Span {
  start: number;
  end: number;
}

/** What the directory keeps of an account's plan: Plus's period as Polar last named it, and when a cancelled Plus stops. */
export interface PlanTerms {
  plan: PlanId;
  period: Span | null;
  endsAt: number | null;
}

/** One allotment of compute time, for what is used between its `start` and `end`; null time is unmetered. */
export interface Period extends Span {
  plan: PlanId;
  includedMs: number | null;
}

/** One bot's machine over an hour. `upSince`: when the stretch it is still up in began. */
export interface MachineHour {
  bot: string;
  upSince: number | null;
  minutes: readonly MinuteCost[];
}

export function totalUsd(minutes: readonly MinuteCost[]): number {
  return minutes.reduce((usd, { cpu, memory, disk }) => usd + cpu + memory + disk, 0);
}

/** How much of the minute from `at` counts toward the account, of the time its machine was up. The rest is Bucky's. */
export function paidShare(at: number, paid: readonly Span[], up: readonly Span[]): number {
  const within = (spans: readonly Span[]) => spans.reduce((ms, { start, end }) => ms + Math.max(0, Math.min(end, at + MINUTE_MS) - Math.max(start, at)), 0);
  const paidMs = within(paid);
  return paidMs === 0 ? 0 : paidMs / Math.max(paidMs, within(up));
}

/** A bot's machine over some time: what it cost in US dollars, `paid` of it in time that counts toward the account,
 * and how much compute time that is by the clock, as accounts are charged, and by cost. */
export interface BotCost {
  bot: string;
  cpu: number;
  memory: number;
  disk: number;
  paid: number;
  clockMs: number;
  costMs: number;
}

/** The calendar month in UTC that holds `now`: every plan's period but a subscription's. */
export function monthOf(now: number): Span {
  const d = new Date(now);
  return { start: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), end: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) };
}

/** Plus's period at `now`, or null once it stopped. While the webhook for a renewal is late, the next period runs as
 * long as the last one did. */
function plusPeriod({ period, endsAt }: PlanTerms, now: number): Span | null {
  if (endsAt !== null && now >= endsAt) return null;
  if (!period) return monthOf(now);
  if (now < period.end) return period;
  if (now >= period.end + RENEWAL_GRACE_MS) return null;
  return { start: period.end, end: period.end + (period.end - period.start) };
}

const FREE_TERMS: PlanTerms = { plan: "free", period: null, endsAt: null };

/** Null terms are those of an account the directory does not know: Free's. */
export function periodAt(known: PlanTerms | null, now: number): Period {
  const terms = known ?? FREE_TERMS;
  const plus = terms.plan === "plus" ? plusPeriod(terms, now) : null;
  const plan = terms.plan === "plus" && !plus ? "free" : terms.plan;
  const included = PLANS[plan].includedSeconds;
  return { plan, ...(plus ?? monthOf(now)), includedMs: included === null ? null : included * 1000 };
}

/** An account's compute time at one moment, in ms. */
export interface Meter {
  period: Period;
  /** This period's stretches that ended, what running bots have used since, and the rest of their permits. */
  usedMs: number;
  runningMs: number;
  promisedMs: number;
  /** Add-on time paid for, and how much of it earlier periods took. */
  creditMs: number;
  drawnMs: number;
}

/** The add-on time this period began with. */
const addOnMs = ({ creditMs, drawnMs }: Meter) => Math.max(0, creditMs - drawnMs);

/** What may still be promised: the period's own time, then the add-on time. */
export function leftMs(m: Meter): number {
  return m.period.includedMs === null ? Number.POSITIVE_INFINITY : Math.max(0, m.period.includedMs + addOnMs(m) - m.usedMs - m.runningMs - m.promisedMs);
}

/** Whether `ms` more fit beside what the account has used, whatever its bots' permits still hold. */
export function fits(m: Meter, ms: number): boolean {
  return leftMs({ ...m, promisedMs: 0 }) >= ms;
}

/** How much of it one permit takes: near the end only half, so the account's other bots can go on with the rest. */
export function windowMs(left: number): number {
  return Math.min(left, PERMIT_WINDOW_MS, Math.max(SHORT_WINDOW_MS, Math.floor(left / 2)));
}

/** The period's use past its own time, which add-on time covers. */
function pastMs({ period, usedMs, runningMs }: Meter): number {
  return period.includedMs === null ? 0 : Math.max(0, usedMs + runningMs - period.includedMs);
}

export function addOnLeftMs(m: Meter): number {
  return Math.max(0, addOnMs(m) - pastMs(m));
}

/** What to add to the add-on time paid for, so that what is left of it moves by `moved`, never below none. Use past
 * every hour paid for is forgiven, so a new order gives all of its time. */
export function creditFor(m: Meter, moved: number): number {
  return m.drawnMs + pastMs(m) + Math.max(0, addOnLeftMs(m) + moved) - m.creditMs;
}

export type Refusal = { reason: "plan_limit"; message: string; resetsAt: number };
/** A permit the Ledger recorded: the bot may stay awake until `until` before the pool asks again. `running`: how many bots the
 * account's plan runs at once. */
export type PermitAnswer = { ok: true; until: number; running: number | null } | ({ ok: false } & Refusal);
export type ProgramPermit = { ok: true } | ({ ok: false } & Refusal);

/** `next`: what the account can buy to go on before `resetsAt`, once billing is set up. */
export function refusal(m: Meter, sold: { plus: boolean; hours: boolean }): Refusal {
  const { period } = m;
  const used = `This month’s ${Math.round((period.includedMs ?? 0) / HOUR_MS)} compute hours on ${PLANS[period.plan].name}${addOnMs(m) > 0 ? " and your add-on hours" : ""} are used up.`;
  const next = period.plan === "free" ? sold.plus && " Upgrade to Plus to go on now." : sold.hours && ` Add ${PACK_SECONDS / 3600} hours to go on now.`;
  return { reason: "plan_limit", message: used + (next || ""), resetsAt: period.end };
}

/** A period's use, in seconds. */
export interface MeterState {
  plan: PlanId;
  periodStart: number;
  periodEnd: number;
  includedSeconds: number | null;
  usedSeconds: number;
  /** What running bots used so far in their stretches, recorded only once they end; `byBot` includes it. */
  runningSeconds: number;
  /** Unfinished stretches plus the unused part of each permit. */
  heldSeconds: number;
  /** Add-on time left. */
  addOnSeconds: number;
  /** Used in the last FORECAST_DAYS days; null for an account whose use does not go back that far. */
  recentSeconds: number | null;
  /** The latest checkouts whose add-on time arrived. */
  credited: string[];
  /** A null bot groups deleted bots, including earlier users of a current id. */
  byBot: { bot: string | null; seconds: number }[];
}

/** The account's plan and compute time, as its Billing page shows them. */
export interface PlanView {
  plan: PlanId;
  name: string;
  /** When the plan's time resets. */
  periodEnd: number;
  /** When a cancelled Plus stops; null while it renews. */
  endsAt: number | null;
  /** A renewal's payment failed, so Plus waits for it. */
  paymentDue: boolean;
  /** Plus costs nothing, until the beta ends. */
  beta: boolean;
  usedSeconds: number;
  includedSeconds: number | null;
  addOnSeconds: number;
  /** When the time left runs out at the pace of the last days, null when not before it resets; absent while the
   * account has too little use to say. */
  forecast?: { runsOutAt: number | null };
  running: number | null;
  byBot: MeterState["byBot"];
  credited: string[];
  offers: Offers;
}

/** What the account can do at Polar now. */
export interface Offers {
  plus: boolean;
  hours: boolean;
  manage: boolean;
}
export type PolarPage = keyof Offers;

/** The last second counts as used, because no bot gets it. */
function shownAsUsed({ includedSeconds, usedSeconds, runningSeconds }: MeterState): number {
  const used = usedSeconds + runningSeconds;
  return includedSeconds !== null && includedSeconds - used <= LEAST_MS / 1000 ? Math.max(used, includedSeconds) : used;
}

export function planView(state: MeterState, account: { endsAt: number | null; paymentDue: boolean; beta: boolean }, offers: Offers, now: number): PlanView {
  const usedSeconds = shownAsUsed(state);
  const view: PlanView = {
    plan: state.plan, name: PLANS[state.plan].name, periodEnd: state.periodEnd, endsAt: state.plan === "plus" ? account.endsAt : null, paymentDue: account.paymentDue, beta: account.beta,
    usedSeconds, includedSeconds: state.includedSeconds, addOnSeconds: state.addOnSeconds,
    running: PLANS[state.plan].running, byBot: state.byBot, credited: state.credited, offers,
  };
  if (state.includedSeconds === null || state.recentSeconds === null) return view;
  const left = Math.max(0, state.includedSeconds - usedSeconds) + state.addOnSeconds;
  return { ...view, forecast: forecast(left, state.recentSeconds, state.periodEnd, now) };
}

/** Days without use count, so the pace is that of the account's ordinary week. */
export function forecast(leftSeconds: number, recentSeconds: number, periodEnd: number, now: number): { runsOutAt: number | null } {
  const runsOutAt = now + (leftSeconds / recentSeconds) * FORECAST_DAYS * DAY_MS;
  return { runsOutAt: runsOutAt < periodEnd ? Math.round(runsOutAt) : null };
}
