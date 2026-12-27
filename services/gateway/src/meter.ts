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
  /** How many bots it may have; null sets no number. */
  bots: number | null;
  /** How much the disks of its bots and the files in its chats may take, in bytes, before the rest uses compute time;
   * null sets no limit. */
  spaceBytes: number | null;
  /** Whether its owner can send bots files over 25 MB. */
  largeFiles: boolean;
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** What an hour of compute time stands for: this much of what a bot's machine costs, in US dollars. */
export const HOUR_USD = 0.12;
export const GB = 1024 ** 3;

/** A period keeps the time it opened with, so a new number here reaches an account at its next period, and in the beta
 * at once. */
export const PLANS: Readonly<Record<PlanId, PlanLimits>> = {
  free: { plan: "free", name: "Free", includedSeconds: 15 * 3600, running: 3, bots: null, spaceBytes: null, largeFiles: false },
  plus: { plan: "plus", name: "Plus", includedSeconds: 80 * 3600, running: 10, bots: 15, spaceBytes: 25 * GB, largeFiles: true },
  founder: { plan: "founder", name: "Founder", includedSeconds: null, running: null, bots: null, spaceBytes: null, largeFiles: true },
};

/** What a program that runs in the cloud counts each time, unless the bot's computer is on, which counts already. */
export const PROGRAM_RUN_MS = 1_000;
/** And once a day for each different program: Cloudflare charges $0.002 for its isolate that day, as much as a minute
 * stands for. */
export const PROGRAM_DAY_MS = 60_000;

/** What Plus costs a month, for the pages that offer it. */
export const PLUS_USD = 20;
/** What each hour costs past those Plus includes, once its owner has bots go on past them, up to a limit a month they
 * set: at most the first of these while no renewal was paid yet, and then the second. */
export const EXTRA_HOUR_USD = 0.2;
export const EXTRA_MOST_USD = { first: 20, renewed: 100 } as const;
export const extraMsOf = (usd: number) => (usd / EXTRA_HOUR_USD) * HOUR_MS;
export const extraUsdOf = (ms: number) => Math.round((ms / HOUR_MS) * EXTRA_HOUR_USD * 100) / 100;
/** Extra time is charged in steps of a ten-thousandth of an hour. */
export const EXTRA_STEP_MS = HOUR_MS / 10_000;
/** The account hears once that this part of its time is used. */
export const MOST_USED = 0.8;

/** What each GB past the plan's space counts as a day, which is what keeping it costs, and how long after there was one
 * that starts. */
export const SPACE_GB_DAY_MS = 20_000;
export const SPACE_GRACE_MS = 3 * DAY_MS;
/** The compute time that keeping so many bytes past the plan's space for an hour stands for. */
export const spaceMs = (bytes: number) => ((bytes / GB) * SPACE_GB_DAY_MS) / 24;

/** The most compute time one permit holds, and how long before its end the pool renews it. */
export const PERMIT_WINDOW_MS = 15 * 60_000;
export const RENEW_BEFORE_MS = 60_000;
/** Longer than RENEW_BEFORE_MS, so a renewed permit is not due again at once. */
const SHORT_WINDOW_MS = 2 * RENEW_BEFORE_MS;
/** Less than this left counts as none. */
export const LEAST_MS = 1000;

/** The most compute time a bot uses in one go with nobody there before it stops and asks. One whose account's time has
 * no limit stops only if its owner set a limit for it. */
export const ALONE_MS = 5 * HOUR_MS;
/** A bot uses time fast once each of its last minutes took this many times as long as it lasted. */
const FAST = 3;
const FAST_MINUTES = 5;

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
  /** On Plus for nothing, until the beta ends. */
  beta: boolean;
  /** The most its owner may let extra hours cost a month, in US dollars; 0 where there are none. */
  extraMostUsd: number;
}

/** One allotment of compute time, for what is used between its `start` and `end`; null time is unmetered. */
export interface Period extends Span {
  plan: PlanId;
  includedMs: number | null;
}

/** What one bot's machine cost by the minute. `upSince`: when the stretch it is still up in began. */
export interface MachineCosts {
  bot: string;
  upSince: number | null;
  minutes: readonly MinuteCost[];
}

export function totalUsd(minutes: readonly MinuteCost[]): number {
  return minutes.reduce((usd, { cpu, memory, disk }) => usd + cpu + memory + disk, 0);
}

/** How many compute hours a machine takes for each hour right now, or null unless that is a lot, and steadily so. */
export function fastPace(minutes: readonly MinuteCost[]): number | null {
  const last = minutes.toSorted((a, b) => b.at - a.at).slice(0, FAST_MINUTES);
  const pace = (some: readonly MinuteCost[]) => msOf(totalUsd(some)) / (some.length * MINUTE_MS);
  return last.length === FAST_MINUTES && last.every((minute) => pace([minute]) >= FAST) ? pace(last) : null;
}

/** How much compute time a machine's cost is. */
export const msOf = (usd: number) => (usd / HOUR_USD) * HOUR_MS;

/** The start of the hour that `at` lies in. */
export const hourOf = (at: number) => Math.floor(at / HOUR_MS) * HOUR_MS;

/** How much of the minute from `at` the account pays for, by the clock, and which share of the minute's cost that is:
 * the rest of the time its machine was up is Bucky's to pay. */
export function paidOf(at: number, paid: readonly Span[], up: readonly Span[]): { ms: number; share: number } {
  const within = (spans: readonly Span[]) => spans.reduce((ms, { start, end }) => ms + Math.max(0, Math.min(end, at + MINUTE_MS) - Math.max(start, at)), 0);
  const ms = within(paid);
  return { ms, share: ms === 0 ? 0 : ms / Math.max(ms, within(up)) };
}

/** A bot's machine over some time: what it cost in US dollars, `paid` of it in time that counts toward the account,
 * and how much time that is by the clock, and as compute time. */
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

const FREE_TERMS: PlanTerms = { plan: "free", period: null, endsAt: null, beta: false, extraMostUsd: 0 };

/** Null terms are those of an account the directory does not know: Free's. */
export function periodAt(known: PlanTerms | null, now: number): Period {
  const terms = known ?? FREE_TERMS;
  const plus = terms.plan === "plus" ? plusPeriod(terms, now) : null;
  const plan = terms.plan === "plus" && !plus ? "free" : terms.plan;
  const included = PLANS[plan].includedSeconds;
  return { plan, ...(plus ?? monthOf(now)), includedMs: included === null ? null : included * 1000 };
}

export function extraMostUsd(terms: PlanTerms | null, now: number): number {
  return terms && periodAt(terms, now).plan === "plus" ? terms.extraMostUsd : 0;
}

/** An account's compute time at one moment, in ms. */
export interface Meter {
  period: Period;
  /** How much more the period may use than it includes, each hour of it charged. */
  extraMs: number;
  /** What this period's bots used, what running ones used since the last cost known of them, and the rest of their
   * permits. The last two go by each bot's recent pace. */
  usedMs: number;
  runningMs: number;
  promisedMs: number;
}

/** What may still be promised. */
export function leftMs({ period, extraMs, usedMs, runningMs, promisedMs }: Meter): number {
  return period.includedMs === null ? Number.POSITIVE_INFINITY : Math.max(0, period.includedMs + extraMs - usedMs - runningMs - promisedMs);
}

/** How much of the period's extra time is used, going by `usedMs` in all. */
export function extraUsedMs({ period, extraMs }: Pick<Meter, "period" | "extraMs">, usedMs: number): number {
  return period.includedMs === null ? 0 : Math.min(extraMs, Math.max(0, usedMs - period.includedMs));
}

/** Whether `ms` more fit beside what the account has used, whatever its bots' permits still hold. */
export function fits(m: Meter, ms: number): boolean {
  return leftMs({ ...m, promisedMs: 0 }) >= ms;
}

/** How long a permit is for a bot that has `left`, by the clock: near the end only half of it, so the account's other
 * bots can go on with the rest. */
export function windowMs(left: number): number {
  return Math.min(left, PERMIT_WINDOW_MS, Math.max(SHORT_WINDOW_MS, Math.floor(left / 2)));
}

export type Refusal = { reason: "plan_limit"; message: string; resetsAt: number };
/** Why a bot stops that used `ms` in one go with nobody there. */
export type AloneTooLong = { reason: "alone"; message: string };
export const aloneTooLong = (ms: number): AloneTooLong => {
  const hours = ms / HOUR_MS;
  return { reason: "alone", message: `It used ${hours} compute ${hours === 1 ? "hour" : "hours"} in one go with nobody here. Its work waits right where it is.` };
};

/** A bot that runs, and since when in one go with nobody there. `limitMs` as in `LivenessReport.aloneMs`. */
export interface Alone {
  bot: string;
  since: number;
  limitMs?: number | null;
}

/** What an account's bots should hear about what their machines cost lately. */
export interface Watched {
  /** Why all of them stop now, if the account's time is used up. */
  refusal: Refusal | null;
  /** Those that used what they may with nobody there. */
  alone: { bot: string; limitMs: number }[];
  /** Those that use time fast. */
  fast: { bot: string; pace: number }[];
}
/** A permit the Ledger recorded: the bot may stay awake until `until` before the pool asks again. `running`: how many bots the
 * account's plan runs at once. */
export type PermitAnswer = { ok: true; until: number; running: number | null } | ({ ok: false } & Refusal);
export type ProgramPermit = { ok: true } | ({ ok: false } & Refusal);

const dollars = (usd: number) => `$${Number.isInteger(usd) ? usd : usd.toFixed(2)}`;

/** `can`: how the account can go on before `resetsAt`, by buying Plus or by letting extra hours cost up to so much. */
export function refusal({ period, extraMs }: Meter, can: { plus: boolean; extraMostUsd: number }): Refusal {
  const hours = `This month’s ${Math.round((period.includedMs ?? 0) / HOUR_MS)} compute hours on ${PLANS[period.plan].name}`;
  const used = extraMs > 0 ? `${hours} and ${dollars(extraUsdOf(extraMs))} of extra hours are used up.` : `${hours} are used up.`;
  const more = extraMs < extraMsOf(can.extraMostUsd) && (extraMs > 0 ? "Raise your limit in Billing to go on now." : "Turn on extra hours in Billing to go on now.");
  const next = can.plus ? "Upgrade to Plus to go on now." : more;
  return { reason: "plan_limit", message: next ? `${used} ${next}` : used, resetsAt: period.end };
}

/** A period's use, in seconds. */
export interface MeterState {
  plan: PlanId;
  periodStart: number;
  periodEnd: number;
  includedSeconds: number | null;
  /** How much more the period may use, each hour of it charged, and what its owner lets that cost a month from now on. */
  extraSeconds: number;
  extraLimitUsd: number;
  usedSeconds: number;
  /** What running bots used since the last cost known of them; `byBot` includes it. */
  runningSeconds: number;
  /** That, plus the unused part of each permit. */
  heldSeconds: number;
  /** Used in the last FORECAST_DAYS days; null for an account whose use does not go back that far. */
  recentSeconds: number | null;
  /** A null bot groups deleted bots, including earlier users of a current id. */
  byBot: BotUse[];
  /** Null where the plan sets no limit. */
  space: SpaceUse | null;
}

/** How much an account's bots' disks and the files in its chats take, beside what its plan includes. */
export interface SpaceUse {
  bytes: number;
  includedBytes: number;
  /** From when on what is more uses compute time; null while nothing is. */
  countsFrom: number | null;
  /** How much of the period's compute time it used. */
  seconds: number;
}

/** What a bot used in a period, `cloudSeconds` of it by its programs in the cloud. `onSeconds`: how long its computer
 * was on, by the clock. `parts`: the shares that processor, memory and disk had in what that used, once known. */
export interface BotUse {
  bot: string | null;
  seconds: number;
  onSeconds: number;
  cloudSeconds: number;
  parts: { cpu: number; memory: number; disk: number } | null;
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
  /** Hours past those, where the account can have them. */
  extra: ExtraHours | null;
  /** When the time left runs out at the pace of the last days, null when not before it resets; absent while the
   * account has too little use to say. */
  forecast?: { runsOutAt: number | null };
  running: number | null;
  bots: number | null;
  byBot: MeterState["byBot"];
  space: SpaceUse | null;
  offers: Offers;
}

/** Hours past the plan's, in US dollars. */
export interface ExtraHours {
  /** What its owner lets them cost a month, 0 while they are off, and the most they may pick now. */
  limitUsd: number;
  mostUsd: number;
  /** What this period's cost so far, and how much more time than included the period may use. */
  usd: number;
  seconds: number;
}

/** What the account can do at Polar now. */
export interface Offers {
  plus: boolean;
  manage: boolean;
}
export type PolarPage = keyof Offers;

/** The last second counts as used, because no bot gets it. */
function shownAsUsed({ includedSeconds, extraSeconds, usedSeconds, runningSeconds }: MeterState): number {
  const used = usedSeconds + runningSeconds;
  const most = includedSeconds === null ? Infinity : includedSeconds + extraSeconds;
  return most - used <= LEAST_MS / 1000 ? Math.max(used, most) : used;
}

function extraHours({ includedSeconds, extraSeconds, extraLimitUsd }: MeterState, usedSeconds: number, mostUsd: number): ExtraHours | null {
  if (includedSeconds === null || (mostUsd === 0 && extraSeconds === 0)) return null;
  const used = Math.min(extraSeconds, Math.max(0, usedSeconds - includedSeconds));
  return { limitUsd: extraLimitUsd, mostUsd, usd: extraUsdOf(used * 1000), seconds: extraSeconds };
}

export function planView(state: MeterState, account: { endsAt: number | null; paymentDue: boolean; beta: boolean; extraMostUsd: number }, offers: Offers, now: number): PlanView {
  const usedSeconds = shownAsUsed(state);
  const view: PlanView = {
    plan: state.plan, name: PLANS[state.plan].name, periodEnd: state.periodEnd, endsAt: state.plan === "plus" ? account.endsAt : null, paymentDue: account.paymentDue, beta: account.beta,
    usedSeconds, includedSeconds: state.includedSeconds, extra: extraHours(state, usedSeconds, account.extraMostUsd),
    running: PLANS[state.plan].running, bots: PLANS[state.plan].bots, byBot: state.byBot, space: state.space, offers,
  };
  if (state.includedSeconds === null || state.recentSeconds === null) return view;
  const left = Math.max(0, state.includedSeconds - usedSeconds);
  return { ...view, forecast: forecast(left, state.recentSeconds, state.periodEnd, now) };
}

/** Days without use count, so the pace is that of the account's ordinary week. */
export function forecast(leftSeconds: number, recentSeconds: number, periodEnd: number, now: number): { runsOutAt: number | null } {
  const runsOutAt = now + (leftSeconds / recentSeconds) * FORECAST_DAYS * DAY_MS;
  return { runsOutAt: runsOutAt < periodEnd ? Math.round(runsOutAt) : null };
}
