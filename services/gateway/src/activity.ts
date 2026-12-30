// Whether the people invited keep writing to their bots: the messages of each account by day, and by week since it joined.
import { allAccounts } from "./directory";
import type { Env } from "./env";
import { FOUNDER } from "./identity";
import { ledger } from "./ledger";
import { dayNumber, dayStart, eachOf } from "./util";

export const WEEK = 7;
export const RECENT_DAYS = 4 * WEEK;
const WEEKS_SHOWN = 12;

export interface DayOfUse {
  /** Days since 1970-01-01 in the report's time zone. */
  day: number;
  messages: number;
  onMs: number;
}

export interface AccountActivity {
  name: string;
  /** Whether telemetry could not be read, so that `days` says nothing. */
  unread: boolean;
  /** Every day from the one it joined to today. Only the last `RECENT_DAYS` have `onMs`. */
  days: DayOfUse[];
  /** The first weeks since it joined; the last of them may still be short. */
  weeks: DayOfUse[][];
}

export interface ActivityReport {
  timezone: string;
  today: number;
  accounts: AccountActivity[];
}

export const activeDays = (days: DayOfUse[]) => days.filter(({ messages }) => messages > 0).length;

export async function activityReport(env: Env, now: number): Promise<ActivityReport> {
  const timezone = env.TIMEZONE || "UTC";
  const today = dayNumber(timezone, now);
  const invited = (await allAccounts(env)).filter(({ id }) => id !== FOUNDER);
  const accounts = await eachOf(invited, async ({ id, name, joinedAt }): Promise<AccountActivity> => {
    const joined = dayNumber(timezone, joinedAt);
    const recent = Math.max(joined, today - RECENT_DAYS + 1);
    const moments = Array.from({ length: today - recent + 2 }, (_, i) => dayStart(timezone, recent + i));
    const [counts, onMs] = await Promise.all([
      env.TELEMETRY.messages({ account: id, bot: null }, { since: dayStart(timezone, joined), until: now }).catch((error: unknown) => {
        console.log(JSON.stringify({ event: "activity.unread", account: id, error: String(error) }));
        return null;
      }),
      ledger(env, id).onMs(moments),
    ]);
    const messages = new Map<number, number>();
    for (const { at, messages: more } of counts ?? []) {
      const day = dayNumber(timezone, at);
      messages.set(day, (messages.get(day) ?? 0) + more);
    }
    const days = Array.from({ length: today - joined + 1 }, (_, i) => ({ day: joined + i, messages: messages.get(joined + i) ?? 0, onMs: onMs[joined + i - recent] ?? 0 }));
    const weeks = Array.from({ length: Math.min(WEEKS_SHOWN, Math.ceil(days.length / WEEK)) }, (_, i) => days.slice(i * WEEK, (i + 1) * WEEK));
    return { name, unread: counts === null, days, weeks };
  });
  return { timezone, today, accounts };
}
