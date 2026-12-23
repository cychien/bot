const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/** When `at` comes, on this device's own clock: "Today at 21:57", "Tomorrow at 09:00", "Thu, Dec 31 at 09:00". */
export function comes(at: number, now: number): string {
  const date = new Date(at);
  const day = new Date(now);
  const time = date.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  if (date.toDateString() === day.toDateString()) return `Today at ${time}`;
  day.setDate(day.getDate() + 1);
  if (date.toDateString() === day.toDateString()) return `Tomorrow at ${time}`;
  const year = date.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" as const };
  return `${date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", ...year })} at ${time}`;
}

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
