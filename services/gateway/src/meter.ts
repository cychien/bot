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
  bots: number;
  /** Compute seconds a period includes; null is unmetered. */
  includedSeconds: number | null;
  /** What a compute hour past the included ones costs; null when the plan has no overage. */
  overageUsdPerHour: number | null;
}

export const PLANS: Readonly<Record<PlanId, PlanLimits>> = {
  free: { plan: "free", name: "Free", bots: 1, includedSeconds: 15 * 3600, overageUsdPerHour: null },
  plus: { plan: "plus", name: "Plus", bots: 15, includedSeconds: 150 * 3600, overageUsdPerHour: 0.15 },
  founder: { plan: "founder", name: "Founder", bots: 15, includedSeconds: null, overageUsdPerHour: null },
};

export function planOf(id: string): PlanLimits {
  return Object.hasOwn(PLANS, id) ? PLANS[id as PlanId] : PLANS.free;
}

/** What a program that runs in the cloud counts each time, unless the bot's computer is on, which counts already. */
export const PROGRAM_RUN_MS = 1_000;
/** And once a day for each different program: Cloudflare charges $0.002 for its isolate that day, about what a minute
 * sells for. */
export const PROGRAM_DAY_MS = 60_000;

/** How much awake time one permit holds, and how long before its end the pool renews it. */
export const PERMIT_WINDOW_MS = 15 * 60_000;
export const RENEW_BEFORE_MS = 60_000;

/** A period's use, as the account's Billing section shows it. */
export interface MeterState {
  plan: PlanId;
  periodStart: number;
  periodEnd: number;
  usedSeconds: number;
  /** Unfinished work plus the unused part of each permit. */
  heldSeconds: number;
  /** What running bots used so far in their stretches, recorded only once they end; `byBot` includes it. */
  runningSeconds: number;
  includedSeconds: number | null;
  /** What the overage so far costs. */
  overageUsd: number;
  /** The most overage may cost this period, as the owner set it; null allows none. */
  capUsd: number | null;
  byBot: { bot: string; seconds: number }[];
}

/** The account's Plan section: the period's use, its plan's terms, and whether Polar is set up for an upgrade. */
export interface PlanView {
  plan: PlanId;
  name: string;
  periodEnd: number;
  usedSeconds: number;
  includedSeconds: number | null;
  overageUsd: number;
  overageUsdPerHour: number | null;
  capUsd: number | null;
  byBot: { bot: string; seconds: number }[];
  billing: boolean;
}

export function planView(state: MeterState, billing: boolean): PlanView {
  const limits = PLANS[state.plan];
  const used = state.usedSeconds + state.runningSeconds;
  return {
    plan: state.plan, name: limits.name, periodEnd: state.periodEnd, usedSeconds: used, includedSeconds: limits.includedSeconds,
    overageUsd: overageUsd(limits, used), overageUsdPerHour: limits.overageUsdPerHour, capUsd: state.capUsd, byBot: state.byBot, billing,
  };
}

export type Refusal = { reason: "plan_limit" | "monthly_cap"; message: string };
export type Reservation = { ok: true; seconds: number } | ({ ok: false } & Refusal);
/** A permit the Ledger recorded: the bot may stay awake until `until` before the pool asks again. */
export type PermitAnswer = { ok: true; until: number } | ({ ok: false } & Refusal);
export type ProgramPermit = { ok: true } | ({ ok: false } & Refusal);

const hours = (seconds: number) => `${Math.round(seconds / 3600)} compute hours`;
const usd = (value: number) => `$${Number.isInteger(value) ? value : value.toFixed(2)}`;

/** The seconds an account may use this period: its included time, and its cap's worth of overage. */
export function allowance(limits: PlanLimits, capUsd: number | null): number {
  if (limits.includedSeconds === null) return Number.POSITIVE_INFINITY;
  const extra = limits.overageUsdPerHour && capUsd ? Math.floor((capUsd / limits.overageUsdPerHour) * 3600) : 0;
  return limits.includedSeconds + extra;
}

/** Whether one more window fits, and how much of it: the whole window, or the shorter last one that is left. A
 * renewal extends the bot's permit, whose time so far is already in `heldSeconds`. */
export function reserve(state: MeterState, limits: PlanLimits, windowSeconds: number): Reservation {
  const left = allowance(limits, state.capUsd) - state.usedSeconds - state.heldSeconds;
  if (left >= windowSeconds) return { ok: true, seconds: windowSeconds };
  if (left >= 1) return { ok: true, seconds: Math.floor(left) };
  return { ok: false, ...refusal(limits, state.capUsd) };
}

/** Whether `seconds` more fit beside what the account has used, whatever its bots' permits still hold. */
export function fits(state: MeterState, limits: PlanLimits, seconds: number): boolean {
  return allowance(limits, state.capUsd) - state.usedSeconds - state.runningSeconds >= seconds;
}

export function refusal(limits: PlanLimits, capUsd: number | null): Refusal {
  const included = hours(limits.includedSeconds ?? 0);
  if (limits.overageUsdPerHour === null) {
    return { reason: "plan_limit", message: `This month's ${included} on ${limits.name} are used up. Upgrade to Plus for 150 hours a month, or your bots go on when the month turns.` };
  }
  if (!capUsd) {
    return { reason: "monthly_cap", message: `This month's ${included} on ${limits.name} are used up. Set a monthly cap for extra hours, at ${usd(limits.overageUsdPerHour)} an hour, to keep your bots working.` };
  }
  return { reason: "monthly_cap", message: `This month's use reached the ${usd(capUsd)} cap you set. Raise the cap to keep your bots working.` };
}

export function overageUsd(limits: PlanLimits, usedSeconds: number): number {
  if (limits.includedSeconds === null || limits.overageUsdPerHour === null) return 0;
  return Math.round((Math.max(0, usedSeconds - limits.includedSeconds) / 3600) * limits.overageUsdPerHour * 100) / 100;
}

/** The calendar month in UTC that holds `now`: Free's period, and Plus's until Polar names the subscription's own. */
export function monthOf(now: number): { start: number; end: number } {
  const d = new Date(now);
  return { start: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), end: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) };
}

/** The period an account's use counts in: Plus's subscription period as Polar named it, carried one period on while
 * the webhook for the next one is late, and the calendar month for every other plan. */
export function periodOf(plan: PlanId, period: { start: number; end: number } | null, now: number): { start: number; end: number } {
  if (plan !== "plus" || !period || now < period.start) return monthOf(now);
  if (now < period.end) return period;
  const length = period.end - period.start;
  const skipped = Math.floor((now - period.end) / length);
  const start = period.end + skipped * length;
  return { start, end: start + length };
}

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/** The compute minutes to send Polar for each hour that ended since the last one sent, one event per account per hour,
 * so a resend is the same event. Each hour carries the whole minutes recorded through its end less those already
 * sent, so a stretch recorded after its hour was sent, and the seconds short of a minute, go into the next hour sent. */
export function closedHours(stretches: readonly { from: number; to: number }[], lastSentHour: number | null, sentMinutes: number, now: number): { hour: number; minutes: number }[] {
  if (!stretches.length) return [];
  const first = lastSentHour === null ? Math.floor(stretches.reduce((first, s) => Math.min(first, s.from), Infinity) / HOUR_MS) : lastSentHour + 1;
  const out: { hour: number; minutes: number }[] = [];
  let sent = sentMinutes;
  for (let hour = first; (hour + 1) * HOUR_MS <= now; hour++) {
    const end = (hour + 1) * HOUR_MS;
    const ms = stretches.reduce((sum, s) => sum + Math.max(0, Math.min(s.to, end) - s.from), 0);
    const minutes = Math.floor(ms / 60_000) - sent;
    if (minutes > 0) {
      out.push({ hour, minutes });
      sent += minutes;
    }
  }
  return out;
}
