// Scheduled runs. A schedule is a standing prompt with a cron expression in one project (its topic and Sprite); at
// each fire the Desk adds a turn to a new session in that project, exactly as if the owner had typed the prompt in its
// topic. A project kept for schedules alone keeps their runs off interactive work's Sprite. The Desk's alarm is the only
// clock: no Worker cron trigger, so a schedule added in chat works at once and nothing else needs deploying. Every
// function here is pure.
import type { TurnId } from "./wire";

export interface Schedule {
  id: string;
  /** Five-field cron, in the Desk's TIMEZONE. */
  cron: string;
  text: string;
  /** The project it runs in: its runs post to that topic and run on that Sprite. */
  project: string;
  /** The fire time the last run was added for, so a fire is added once however often the alarm runs. */
  lastFiredAt: number | null;
  createdAt: number;
}

interface Field {
  name: string;
  min: number;
  max: number;
  names?: readonly string[];
}

const FIELDS: readonly Field[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"] },
  { name: "day of week", min: 0, max: 7, names: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] },
];

interface Parsed {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  /** Cron's rule: when both day fields are restricted, a day matching either fires. */
  eitherDay: boolean;
}

function value(text: string, field: Field): number {
  const named = field.names?.indexOf(text.toLowerCase()) ?? -1;
  if (named >= 0) return named + (field.name === "month" ? 1 : 0);
  if (!/^\d+$/.test(text)) throw new Error(`${field.name}: "${text}" is not a number`);
  const n = Number(text);
  if (n < field.min || n > field.max) throw new Error(`${field.name}: ${n} is outside ${field.min}-${field.max}`);
  return n;
}

function parseField(text: string, field: Field): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const [range, stepText] = part.split("/") as [string, string | undefined];
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`${field.name}: step "${stepText}" must be a positive number`);
    let lo: number;
    let hi: number;
    if (range === "*") [lo, hi] = [field.min, field.max];
    else if (range.includes("-")) {
      const [a, b] = range.split("-") as [string, string];
      [lo, hi] = [value(a, field), value(b, field)];
      if (lo > hi) throw new Error(`${field.name}: range ${range} runs backwards`);
    } else {
      lo = value(range, field);
      hi = stepText === undefined ? lo : field.max;
    }
    for (let n = lo; n <= hi; n += step) out.add(field.name === "day of week" && n === 7 ? 0 : n);
  }
  return out;
}

function parse(cron: string): Parsed {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`a cron has 5 fields (minute hour day month weekday); this has ${parts.length}`);
  const sets = parts.map((p, i) => parseField(p, FIELDS[i]!));
  return {
    minutes: sets[0]!,
    hours: sets[1]!,
    days: sets[2]!,
    months: sets[3]!,
    weekdays: sets[4]!,
    eitherDay: parts[2] !== "*" && parts[4] !== "*",
  };
}

/** The problem with a cron expression, or null when it parses. */
export function cronProblem(cron: string): string | null {
  try {
    parse(cron);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

interface Wall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

const formats = new Map<string, Intl.DateTimeFormat>();

function format(timezone: string): Intl.DateTimeFormat {
  let f = formats.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formats.set(timezone, f);
  }
  return f;
}

/** The wall clock of `at` in `timezone`. */
export function wall(at: number, timezone: string): Wall {
  const p = Object.fromEntries(format(timezone).formatToParts(at).map((x) => [x.type, Number(x.value)]));
  const weekday = new Date(Date.UTC(p.year!, p.month! - 1, p.day!)).getUTCDay();
  return { year: p.year!, month: p.month!, day: p.day!, hour: p.hour!, minute: p.minute!, weekday };
}

function offsetMs(timezone: string, at: number): number {
  const p = Object.fromEntries(format(timezone).formatToParts(at).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - Math.floor(at / 1000) * 1000;
}

/** The instant a wall-clock time in `timezone` names (the earlier one when a clock change repeats it). */
export function zoned(timezone: string, year: number, month: number, day: number, hour = 0, minute = 0): number {
  const asUtc = Date.UTC(year, month - 1, day, hour, minute);
  const guess = asUtc - offsetMs(timezone, asUtc);
  return asUtc - offsetMs(timezone, guess);
}

/** Midnight of `at`'s day in `timezone`, for "today" in /usage. */
export function startOfDay(at: number, timezone: string): number {
  const w = wall(at, timezone);
  return zoned(timezone, w.year, w.month, w.day);
}

const MAX_DAYS = 4 * 366 + 1;

/** The first fire time strictly after `after`, in `timezone`. A cron that can never fire (February 30) has none:
 * Infinity. */
export function nextFire(cron: string, timezone: string, after: number): number {
  const c = parse(cron);
  const start = wall(after, timezone);
  const day0 = Date.UTC(start.year, start.month - 1, start.day);
  for (let d = 0; d < MAX_DAYS; d++) {
    const date = new Date(day0 + d * 86_400_000);
    const [year, month, day, weekday] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCDay()];
    if (!c.months.has(month)) continue;
    const dayOk = c.eitherDay ? c.days.has(day) || c.weekdays.has(weekday) : c.days.has(day) && c.weekdays.has(weekday);
    if (!dayOk) continue;
    for (const hour of [...c.hours].sort((a, b) => a - b)) {
      for (const minute of [...c.minutes].sort((a, b) => a - b)) {
        const at = zoned(timezone, year, month, day, hour, minute);
        if (at > after) return at;
      }
    }
  }
  return Infinity;
}

const WINDOWS_MS = [3600_000, 86_400_000, 32 * 86_400_000, 367 * 86_400_000];

/** The fire due now, if any: the latest fire time in (lastFiredAt ?? createdAt, now]. Fires missed while the Desk was
 * idle collapse into one run: a daily report that was due twice runs once. */
export function dueFire(schedule: Schedule, timezone: string, now: number): number | null {
  const since = schedule.lastFiredAt ?? schedule.createdAt;
  if (nextFire(schedule.cron, timezone, since) > now) return null;
  for (const window of [...WINDOWS_MS, Infinity]) {
    let fire = nextFire(schedule.cron, timezone, Math.max(since, now - window));
    if (fire > now) continue;
    for (let next = nextFire(schedule.cron, timezone, fire); next <= now; next = nextFire(schedule.cron, timezone, next)) fire = next;
    return fire;
  }
  return null;
}

/** The turn id of one fire: stable, so an alarm that runs twice adds the run once. */
export function fireTurnId(schedule: Schedule, fireAt: number): TurnId {
  return `cron:${schedule.id}:${fireAt}`;
}
