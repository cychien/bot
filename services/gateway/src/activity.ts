// Whether the people invited keep writing to their bots: each account's messages by day, by week since it joined, and
// within each recent day beside the time its machines were on.
import { allAccounts } from "./directory";
import type { Env } from "./env";
import { FOUNDER } from "./identity";
import { ledger } from "./ledger";
import type { Span } from "./meter";
import { dayNumber, dayStart, eachOf } from "./util";

export const WEEK = 7;
const MOST_RECENT_DAYS = 2 * WEEK;
const FEWEST_RECENT_DAYS = 5;
const WEEKS_SHOWN = 12;
const MINUTE_MS = 60_000;
/** Machine time with a shorter break than this reads as one stretch. */
const BREAK_MS = 3 * MINUTE_MS;
/** A message comes before the wake it causes, and telemetry gives it by the minute. */
const WAKE_MS = 2 * MINUTE_MS;

/** Time in which at least one machine of the account was on, and the messages its people sent in it. */
export interface Stretch extends Span {
  messages: number;
}

export interface DayOfUse {
  /** Days since 1970-01-01 in the report's time zone. */
  day: number;
  messages: number;
}

export interface RecentDay extends DayOfUse, Span {
  stretches: Stretch[];
}

export interface AccountActivity {
  name: string;
  joined: number;
  /** Every day from the one it joined to today. */
  days: DayOfUse[];
  /** The days of `days` that the report shows one by one. */
  recent: RecentDay[];
}

export interface ActivityReport {
  timezone: string;
  now: number;
  today: number;
  /** The first of the days shown one by one. */
  since: number;
  accounts: AccountActivity[];
  /** Accounts whose messages telemetry could not give, and which are therefore not in `accounts`. */
  unread: string[];
}

export const activeDays = (days: DayOfUse[]) => days.filter(({ messages }) => messages > 0).length;
export const messagesIn = (days: DayOfUse[]) => days.reduce((sum, { messages }) => sum + messages, 0);
export const weeksOf = ({ days }: AccountActivity) =>
  Array.from({ length: Math.min(WEEKS_SHOWN, Math.ceil(days.length / WEEK)) }, (_, i) => days.slice(i * WEEK, (i + 1) * WEEK));

function joinedUp(spans: Span[]): Span[] {
  const joined: Span[] = [];
  for (const { start, end } of spans.toSorted((a, b) => a.start - b.start)) {
    const last = joined.at(-1);
    if (last && start - last.end < BREAK_MS) last.end = Math.max(last.end, end);
    else joined.push({ start, end });
  }
  return joined;
}

export async function activityReport(env: Env, now: number): Promise<ActivityReport> {
  const timezone = env.TIMEZONE || "UTC";
  const today = dayNumber(timezone, now);
  const invited = (await allAccounts(env)).filter(({ id }) => id !== FOUNDER)
    .map((account) => ({ ...account, joined: dayNumber(timezone, account.joinedAt) }));
  const oldest = today - Math.min(today, ...invited.map(({ joined }) => joined)) + 1;
  const since = today - Math.min(MOST_RECENT_DAYS, Math.max(FEWEST_RECENT_DAYS, oldest)) + 1;
  const bounds = Array.from({ length: today - since + 1 }, (_, i): Span => ({ start: dayStart(timezone, since + i), end: dayStart(timezone, since + i + 1) }));

  const unread: string[] = [];
  const read = await eachOf(invited, async ({ id, name, joined }): Promise<AccountActivity | null> => {
    const [counts, spans] = await Promise.all([
      env.TELEMETRY.messages({ account: id, bot: null }, { since: dayStart(timezone, joined), until: now }).catch((error: unknown) => {
        console.log(JSON.stringify({ event: "activity.unread", account: id, error: String(error) }));
        return null;
      }),
      ledger(env, id).onBetween(bounds[0]!.start, now),
    ]);
    if (!counts) {
      unread.push(name);
      return null;
    }
    const byDay = new Map<number, number>();
    for (const { at, messages } of counts) {
      const day = dayNumber(timezone, at);
      byDay.set(day, (byDay.get(day) ?? 0) + messages);
    }
    const days = Array.from({ length: today - joined + 1 }, (_, i): DayOfUse => ({ day: joined + i, messages: byDay.get(joined + i) ?? 0 }));
    const on = joinedUp(spans);
    const recent = days.filter(({ day }) => day >= since).map((day): RecentDay => {
      const { start, end } = bounds[day.day - since]!;
      const stretches = on.filter((span) => span.end > start && span.start < end).map((span): Stretch => {
        const part = { start: Math.max(span.start, start), end: Math.min(span.end, end) };
        const within = counts.filter(({ at }) => at >= start && at < end && at >= part.start - WAKE_MS && at < part.end);
        return { ...part, messages: within.reduce((sum, { messages }) => sum + messages, 0) };
      });
      return { ...day, start, end, stretches };
    });
    return { name, joined, days, recent };
  });
  return { timezone, now, today, since, accounts: read.filter((account) => account !== null), unread };
}
