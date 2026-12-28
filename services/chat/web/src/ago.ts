const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

const NEAR_DAYS: Record<number, string> = { [-1]: "Yesterday", 0: "Today", 1: "Tomorrow" };

const midnight = (at: number) => new Date(at).setHours(0, 0, 0, 0);
const daysAhead = (at: number, now: number) => Math.round((midnight(at) - midnight(now)) / DAY);
const clock = (at: number) => new Date(at).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function date(at: number, now: number, weekday?: "short"): string {
  const year = new Date(at).getFullYear() === new Date(now).getFullYear() ? undefined : "numeric";
  return new Date(at).toLocaleDateString("en-US", { weekday, month: "short", day: "numeric", year });
}

/** A moment on this device's own clock: "Today at 21:57", "Tomorrow at 09:00", "Thu, Dec 31 at 09:00". */
export const moment = (at: number, now: number): string => `${NEAR_DAYS[daysAhead(at, now)] ?? date(at, now, "short")} at ${clock(at)}`;

/** The same in the middle of a sentence: "today at 21:57". */
export const momentWithin = (at: number, now: number): string => moment(at, now).replace(/^(Yesterday|Today|Tomorrow)/, (day) => day.toLowerCase());

/** The same in a narrow list: "21:57" today, else "Dec 31". */
export const shortMoment = (at: number, now: number): string => (daysAhead(at, now) === 0 ? clock(at) : date(at, now));

/** How long ago `at` was, in the sidebar's short form: now, 18m, 2h, 3d, 5w, 2y. */
export function ago(at: number, now: number): string {
  const past = Math.max(0, now - at);
  if (past < MINUTE) return "now";
  if (past < HOUR) return `${Math.floor(past / MINUTE)}m`;
  if (past < DAY) return `${Math.floor(past / HOUR)}h`;
  if (past < WEEK) return `${Math.floor(past / DAY)}d`;
  if (past < 365 * DAY) return `${Math.floor(past / WEEK)}w`;
  return `${Math.floor(past / (365 * DAY))}y`;
}
