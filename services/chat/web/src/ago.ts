const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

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
