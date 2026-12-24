// Routines and rules are one thing: an automation is a trigger and a prompt, and running one opens (or continues) a
// conversation with a turn, exactly as a person's message does. A routine's trigger is a schedule, or one time after
// which it is gone; a rule's is an event from one of the bot's connections. Either can have a check, a program that
// decides whether there is anything to run for. One table, one run path, one idempotency rule. Pure; the Desk's alarm
// calls these.
import { CHECK_LIMIT, HARNESSES, type HarnessId, type Information, type TurnId } from "./wire.ts";

export type Trigger =
  /** Five-field cron in `timezone`. */
  | { on: "schedule"; cron: string; timezone: string }
  /** One run, at the wall-clock time `at` in `timezone`: `2026-12-24T15:00`, with seconds when it has any. */
  | { on: "once"; at: string; timezone: string }
  | {
      on: "event";
      event: string;
      /** The bot's own connection the event comes through. */
      connection: string;
      /** A channel, repository, or mailbox; null for anywhere the connection reaches. */
      place: string | null;
      /** Every pair must equal the event's field of that name. */
      filter: Record<string, string>;
      from: "owner" | "allowed" | "anyone";
      reply?: "thread" | "silent";
    };

export interface AlertRule {
  when: string;
  repeat: "change" | "each" | "once";
}

export const ALERT_LIMIT = 500;

export interface Automation {
  id: string;
  title: string;
  trigger: Trigger;
  /** What the bot is told to do, in the account's own words. Empty only when what its check finds is all it is for. */
  prompt: string;
  /** A program that runs first, each time: the bot runs only once it finds something. `onComputer` says where. */
  check?: string;
  /** `new`: every run is a conversation of its own. `linked`: so is each of these, but it starts from `chat` and reports
   * back there. `continue`: one conversation across runs, which for a one-time run is the chat it was asked in. */
  conversation: "new" | "linked" | "continue";
  /** Only the Desk sets it: what a client or a bot sends here is dropped. */
  chat?: string;
  inbox?: boolean;
  alert?: AlertRule;
  /** Null for the bot's defaults. */
  harness: HarnessId | null;
  model: string | null;
  effort: string | null;
  enabled: boolean;
}

export type AutomationBody = Omit<Automation, "id">;

/** A script names its interpreter, and runs on the bot's computer. Any other check is JavaScript for the cloud, which
 * needs no computer awake. */
export const onComputer = (check: string): boolean => check.startsWith("#!");

/** What a trigger's times are read against. */
export interface Clock {
  now: number;
  /** The owner's own timezone, for a trigger that names none; null while no device has told it. */
  timezone: string | null;
}

export function sendsToInbox(automation: AutomationBody): boolean {
  return automation.inbox ?? (!automation.alert && automation.trigger.on !== "event");
}

/** A routine or a rule is which trigger it has, never a field that could disagree with it. */
export function kindOf(automation: Pick<Automation, "trigger">): "routine" | "rule" {
  return automation.trigger.on === "event" ? "rule" : "routine";
}

/** What only running an automation changes, beside its config body. */
export interface AutomationRun {
  id: string;
  nextRunAt: number | null;
  lastRunAt: number | null;
  /** The conversation its last run opened or continued. */
  tab: string | null;
  /** The chat a linked routine belongs to; absent once that is deleted. */
  chat?: { tab: string; title: string };
  check?: { at: number; error: string | null };
  /** How long its last runs took, on average. */
  tookMs?: number;
}

/** `repair`: the run is asked to mend the check too. */
export type CheckResult = { output: string; error?: undefined } | { output: string; error: string; repair: boolean };

/** The live row of an automation: its current body plus what running it changes. */
export interface AutomationRow {
  bot: string;
  automation: Automation;
  /** When it runs next (routines only), spread already applied. */
  nextDue: number | null;
  tab: string | null;
  lastRunAt: number | null;
}

export const MIN_INTERVAL_MS = 5 * 60_000;
export const AUTOMATIONS_PER_BOT = 50;
export const SPREAD_MS = 2_000;
export const AUTOMATION_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PROMPT_LIMIT = 16_000;
const CONVERSATIONS = ["new", "linked", "continue"] as const;
const TITLE_LIMIT = 80;
const MAX_MISSED = 100;
const MAX_DELAY_MINUTES = 366 * 24 * 60;

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const short = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const optional = (v: unknown, max: number): v is string | null | undefined => v === undefined || v === null || (short(v, max) && v.trim() !== "");

/** The automation an info-column save or the bot sent, or why it is not one. Checks its shape and its schedule;
 * what depends on the bot (its connections, how many it has) the Desk checks with `automationProblems`. */
export function parseAutomation(id: string, input: unknown, clock: Clock = { now: Date.now(), timezone: null }): Automation | string {
  if (!AUTOMATION_ID.test(id)) return "Use up to 40 lowercase letters, numbers and dashes for a routine's id.";
  if (!object(input)) return "Invalid routine.";
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title || title.length > TITLE_LIMIT) return `Give it a name of up to ${TITLE_LIMIT} characters.`;
  const check = input.check == null ? "" : typeof input.check === "string" && input.check.trim();
  if (check === false || check.length > CHECK_LIMIT) return `A check is a program of up to ${CHECK_LIMIT.toLocaleString("en-US")} characters.`;
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if ((!prompt && !check) || prompt.length > PROMPT_LIMIT) return `Say what it does, in up to ${PROMPT_LIMIT.toLocaleString("en-US")} characters.`;
  const conversation = input.conversation as Automation["conversation"] | undefined;
  if (conversation !== undefined && !CONVERSATIONS.includes(conversation)) return "Choose \"here\" or \"new\" for its conversation.";
  if (input.harness !== undefined && input.harness !== null && !HARNESSES.includes(input.harness as HarnessId)) return `Choose an agent: ${HARNESSES.join(" or ")}.`;
  if (!optional(input.model, 100) || !optional(input.effort, 40)) return "Invalid model or effort.";
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") return "Say whether it is on with true or false.";
  if (input.inbox !== undefined && typeof input.inbox !== "boolean") return "Use true or false for Inbox delivery.";
  const trigger = parseTrigger(input.trigger, clock);
  if (typeof trigger === "string") return trigger;
  if (trigger.on === "once" && input.enabled === false) return "A one-time routine cannot be paused. Remove it instead.";
  if (conversation === "linked" && trigger.on !== "schedule") return "Only a recurring routine belongs to a chat.";
  let alert: AlertRule | undefined;
  if (input.alert != null) {
    if (!object(input.alert) || typeof input.alert.when !== "string" || !input.alert.when.trim() || input.alert.when.trim().length > ALERT_LIMIT) {
      return `Describe when to notify you in up to ${ALERT_LIMIT} characters.`;
    }
    const repeat = trigger.on === "once" ? "once" : input.alert.repeat ?? (trigger.on === "schedule" ? "change" : "each");
    if (repeat !== "change" && repeat !== "each" && repeat !== "once") return "Choose change, each or once for alert frequency.";
    // What a check finds is new already, and no run comes in between to say that the condition cleared.
    alert = { when: input.alert.when.trim(), repeat: check && repeat === "change" ? "each" : repeat };
  }
  return {
    id,
    title,
    ...(alert && { alert }),
    trigger,
    prompt,
    ...(check && { check }),
    conversation: conversation ?? (trigger.on === "once" ? "continue" : "new"),
    ...(typeof input.inbox === "boolean" && { inbox: input.inbox }),
    harness: (input.harness as HarnessId | null | undefined) ?? null,
    model: (input.model as string | null | undefined) ?? null,
    effort: (input.effort as string | null | undefined) ?? null,
    enabled: (input.enabled as boolean | undefined) ?? true,
  };
}

function parseTrigger(input: unknown, clock: Clock): Trigger | string {
  if (!object(input)) return "Say when it runs: a schedule, one time, or an event.";
  if (input.on === "schedule") {
    const timezone = input.timezone ?? clock.timezone;
    if (!short(input.cron, 100) || !short(timezone, 64)) return "A schedule needs a cron and a timezone.";
    const cron = input.cron.trim().replace(/\s+/g, " ");
    const problem = scheduleProblem(cron, timezone);
    return problem ?? { on: "schedule", cron, timezone };
  }
  if (input.on === "once") return parseOnce(input, clock);
  if (input.on === "event") {
    if (!short(input.event, 60) || !input.event || !short(input.connection, 60) || !input.connection) return "An event trigger needs an event and a connection.";
    if (input.place !== undefined && input.place !== null && !short(input.place, 200)) return "Invalid place.";
    const filter = input.filter ?? {};
    if (!object(filter) || Object.keys(filter).length > 10 || !Object.values(filter).every((v) => short(v, 200))) return "A filter is up to 10 fields, each a text.";
    if (input.reply !== undefined && input.reply !== "silent" && input.reply !== "thread") return "Choose silent or thread for reply.";
    const from = input.from ?? "owner";
    if (from !== "owner" && from !== "allowed" && from !== "anyone") return 'Say whose events start it: "owner", "allowed", or "anyone".';
    return { on: "event", event: input.event, connection: input.connection, place: (input.place as string | null | undefined) ?? null, filter: filter as Record<string, string>, from, ...(input.reply ? { reply: input.reply } : {}) };
  }
  return 'Say when it runs: { on: "schedule", cron }, { on: "once", at } or { on: "once", inMinutes }, or { on: "event", ... }.';
}

const LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;

/** One time, however it was said: a wall-clock time in a timezone, an instant with its own offset, or `inMinutes` from
 * now, which wins over a time it moves. Kept as the wall-clock time. */
function parseOnce(input: Record<string, unknown>, clock: Clock): Trigger | string {
  const timezone = input.timezone ?? clock.timezone ?? "UTC";
  if (typeof timezone !== "string" || !validZone(timezone)) return notAZone(timezone);
  const at = (instant: number): Trigger => ({ on: "once", at: localTime(instant, timezone), timezone });
  if (input.inMinutes !== undefined) {
    const minutes = input.inMinutes;
    if (typeof minutes !== "number" || !(minutes > 0 && minutes <= MAX_DELAY_MINUTES)) return "inMinutes is how many minutes from now, up to a year.";
    return at(clock.now + minutes * 60_000);
  }
  const text = typeof input.at === "string" ? input.at.trim().replace(" ", "T") : "";
  const match = LOCAL_TIME.exec(text);
  if (!match) return "Say when with at, a wall-clock time such as 2026-12-24T15:00, or with inMinutes, a number of minutes from now.";
  const local = `${text.slice(0, 16)}:${match[6] ?? "00"}`;
  const read = Date.parse(`${local}Z`);
  if (!Number.isFinite(read) || new Date(read).toISOString().slice(0, 19) !== local) return `${text} is not a real date and time.`;
  if (match[7]) return at(Date.parse(`${local}${match[7]}`));
  if (input.timezone == null && clock.timezone === null) return "Say which timezone the time is in, such as Asia/Taipei.";
  return at(onceAt({ at: local, timezone }));
}

/** The wall clock of `instant` in `timezone`, to the minute when it has no seconds. */
export function localTime(instant: number, timezone: string): string {
  const { year, month, day, hour, minute } = wall(instant, timezone);
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  const seconds = new Date(instant).getUTCSeconds();
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}${seconds ? `:${pad(seconds)}` : ""}`;
}

/** The instant of a one-time trigger. */
export function onceAt({ at, timezone }: Pick<Extract<Trigger, { on: "once" }>, "at" | "timezone">): number {
  const [year, month, day, hour, minute, seconds = 0] = at.split(/\D/).map(Number) as [number, number, number, number, number, number?];
  return instantOf({ year, month, day, hour, minute }, timezone) + seconds * 1000;
}

/** Why this automation cannot be saved now for a bot with these connections and this many other automations, or []. */
export function automationProblems(automation: Automation, connections: readonly BotConnection[], others: number, now: number): string[] {
  const problems: string[] = [];
  if (others >= AUTOMATIONS_PER_BOT) problems.push(`A bot holds at most ${AUTOMATIONS_PER_BOT} routines and rules. Remove one first.`);
  const trigger = automation.trigger;
  if (trigger.on === "once" && onceAt(trigger) <= now) problems.push(`${trigger.at} has already passed: it is ${localTime(now, trigger.timezone)} in ${trigger.timezone}. Choose a later time.`);
  if (trigger.on === "event") {
    const connection = connections.find((c) => c.id === trigger.connection);
    if (!connection) problems.push(`This bot has no ${capitalized(trigger.connection)} connector. Connect it in Bot info > Connections first.`);
    else if (!connection.events.includes(trigger.event)) {
      problems.push(`${capitalized(connection.provider)} has no event "${trigger.event}". Use one of: ${connection.events.join(", ")}.`);
    }
  }
  return problems;
}

/** One of the bot's connections, with the events its provider sends. */
export interface BotConnection {
  enabled?: boolean;
  id: string;
  provider: string;
  events: readonly string[];
}

const capitalized = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

const WHO = { owner: "You", allowed: "You or the people you allow", anyone: "Anyone" } as const;
/** What someone does to set an event off, as [after "Anyone", after "You"]. */
const DOES: Record<string, [string, string]> = {
  "slack.mention": ["mentions the bot in Slack", "mention the bot in Slack"],
  "slack.message": ["posts in Slack", "post in Slack"],
  "github.issue": ["opens or changes an issue on GitHub", "open or change an issue on GitHub"],
  "github.pull_request": ["opens or changes a pull request on GitHub", "open or change a pull request on GitHub"],
  "google.mail": ["sends you mail in Gmail", "send you mail in Gmail"],
  "google.event_soon": ["has an event coming up on Google Calendar", "have an event coming up on Google Calendar"],
};

/** When an automation runs, in words. */
export function describeTrigger(trigger: Trigger): string {
  if (trigger.on === "event") return describeRule(trigger);
  const when = trigger.on === "once" ? `Once on ${dateText(onceAt(trigger), trigger.timezone)}` : describeSchedule(trigger.cron);
  return `${when}, ${trigger.timezone}`;
}

export const dateText = (at: number, timezone: string) =>
  new Intl.DateTimeFormat("en-US", { timeZone: timezone, dateStyle: "medium", timeStyle: "short", hourCycle: "h23" }).format(at);

export function describeRule(t: Extract<Trigger, { on: "event" }>): string {
  const [one, many] = DOES[t.event] ?? [`sets off ${t.event}`, `set off ${t.event}`];
  const fields = { ...t.filter };
  let channel = "";
  let messages = "";
  if (t.event === "slack.message" || t.event === "slack.mention") {
    if (fields.channel_name) {
      channel = ` #${fields.channel_name}`;
      delete fields.channel_name;
    }
    if (fields.thread === "yes" || fields.thread === "no") {
      messages = fields.thread === "yes" ? " · Thread replies only" : " · Top-level messages only";
      delete fields.thread;
    }
  }
  const where = t.place === null ? "" : `, in ${t.place}`;
  const filter = Object.entries(fields).map(([k, v]) => `${k} is ${v}`);
  return `${WHO[t.from]} ${t.from === "anyone" ? one : many}${channel}${where}${filter.length ? `, where ${filter.join(" and ")}` : ""}${messages}${t.reply === "silent" ? " · No reply to source" : ""}`;
}

/** Why a schedule cannot run: a cron that does not parse, an unknown zone, one more often than every 5 minutes, or
 * one that never comes. */
export function scheduleProblem(cron: string, timezone: string): string | null {
  if (!validZone(timezone)) return notAZone(timezone);
  const parsed = parseCron(cron);
  if (typeof parsed === "string") return parsed;
  if (shortestGapMs(parsed) < MIN_INTERVAL_MS) return "A routine runs at most every 5 minutes.";
  if (nextMinute(parsed, timezone, Date.UTC(2026, 0, 1)) === null) return "That schedule never comes.";
  return null;
}

const notAZone = (timezone: unknown) => `${String(timezone)} is not a timezone. Use one such as Asia/Taipei or Europe/London.`;

interface Cron {
  minutes: number[];
  hours: number[];
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  anyDay: boolean;
  anyWeekday: boolean;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const FIELDS = [
  { name: "minute", min: 0, max: 59, names: null },
  { name: "hour", min: 0, max: 23, names: null },
  { name: "day of month", min: 1, max: 31, names: null },
  { name: "month", min: 1, max: 12, names: MONTHS },
  { name: "day of week", min: 0, max: 7, names: WEEKDAYS },
] as const;

/** Five fields: minute, hour, day of month, month, day of week (0 or 7 is Sunday), each `*`, a number or name, a
 * range, a list, or a step (`*\/15`, `1-5/2`). When both day fields are restricted, either one matching runs it. */
export function parseCron(cron: string): Cron | string {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return "A schedule is five fields: minute, hour, day of month, month, day of week.";
  const sets: number[][] = [];
  for (const [i, part] of parts.entries()) {
    const field = FIELDS[i]!;
    const values = parseField(part!, field.min, field.max, field.names);
    if (values === null) return `"${part}" is not a valid ${field.name}.`;
    sets.push(values);
  }
  const weekdays = new Set(sets[4]!.map((d) => d % 7));
  return {
    minutes: sets[0]!,
    hours: sets[1]!,
    days: new Set(sets[2]),
    months: new Set(sets[3]),
    weekdays,
    anyDay: parts[2] === "*",
    anyWeekday: parts[4] === "*",
  };
}

function parseField(text: string, min: number, max: number, names: readonly string[] | null): number[] | null {
  const values = new Set<number>();
  const number = (token: string): number | null => {
    const named = names?.indexOf(token.toLowerCase()) ?? -1;
    const value = named >= 0 ? named + (min === 1 ? 1 : 0) : /^\d{1,2}$/.test(token) ? Number(token) : NaN;
    return Number.isInteger(value) && value >= min && value <= max ? value : null;
  };
  for (const item of text.split(",")) {
    const match = /^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d{1,2}))?$/i.exec(item);
    if (!match) return null;
    const step = match[2] === undefined ? 1 : Number(match[2]);
    if (step < 1) return null;
    let from = min;
    let to = max;
    if (match[1] !== "*") {
      const [a, b] = match[1]!.split("-");
      const start = number(a!);
      const end = b === undefined ? (match[2] === undefined ? start : max) : number(b);
      if (start === null || end === null || end < start) return null;
      from = start;
      to = end;
    }
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return [...values].sort((a, b) => a - b);
}

/** The shortest time between two runs: within an hour from its minutes, and across an hour boundary only when two
 * neighboring hours both run. */
function shortestGapMs(cron: Cron): number {
  let gap = Infinity;
  for (let i = 1; i < cron.minutes.length; i++) gap = Math.min(gap, cron.minutes[i]! - cron.minutes[i - 1]!);
  const hours = new Set(cron.hours);
  const neighbors = cron.hours.some((h) => hours.has((h + 1) % 24));
  if (neighbors) gap = Math.min(gap, 60 - cron.minutes.at(-1)! + cron.minutes[0]!);
  return gap * 60_000;
}

const zones = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let f = zones.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
    zones.set(zone, f);
  }
  return f;
}

function validZone(zone: string): boolean {
  if (!zone || zone.length > 64) return false;
  try {
    formatter(zone);
    return true;
  } catch {
    return false;
  }
}

interface Wall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function wall(at: number, zone: string): Wall {
  const parts = Object.fromEntries(formatter(zone).formatToParts(at).map((p) => [p.type, p.value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour) % 24, minute: Number(parts.minute) };
}

const asUtc = (w: Wall) => Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);

/** The instant a wall-clock minute in `zone` names. A minute that happens twice (clocks going back) is its first; one
 * that never happens (clocks going forward) is the moment the clocks skip to. */
function instantOf(w: Wall, zone: string): number {
  const guess = asUtc(w);
  const read = [guess - DAY_MS, guess + DAY_MS].map((near) => guess - (asUtc(wall(near, zone)) - near));
  const exact = read.filter((t) => asUtc(wall(t, zone)) === guess);
  return exact.length ? Math.min(...exact) : Math.max(...read);
}

const DAY_MS = 86_400_000;
const HORIZON_DAYS = 366 * 9;

/** `date` names the day by its UTC fields. */
export function runsOn(cron: Cron, date: Date): boolean {
  if (!cron.months.has(date.getUTCMonth() + 1)) return false;
  const day = cron.days.has(date.getUTCDate());
  const weekday = cron.weekdays.has(date.getUTCDay());
  return cron.anyDay ? cron.anyWeekday || weekday : cron.anyWeekday ? day : day || weekday;
}

/** The first minute the cron names in `zone` that is later than `after`, or null if none within nine years. */
function nextMinute(cron: Cron, zone: string, after: number): number | null {
  const start = wall(after, zone);
  const first = Date.UTC(start.year, start.month - 1, start.day);
  for (let d = 0; d < HORIZON_DAYS; d++) {
    const date = new Date(first + d * DAY_MS);
    if (!runsOn(cron, date)) continue;
    // Two hours of slack, so a zone's offset change that day cannot skip a minute that is still ahead.
    const floor = d === 0 ? start.hour * 60 + start.minute - 120 : -1;
    for (const hour of cron.hours) {
      for (const minute of cron.minutes) {
        if (hour * 60 + minute < floor) continue;
        const at = instantOf({ year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour, minute }, zone);
        if (at > after) return at;
      }
    }
  }
  return null;
}

/** How far past its scheduled minute a routine starts: stable per (bot, automation), in [0, SPREAD_MS). */
export function spread(bot: string, automationId: string): number {
  let hash = 0x811c9dc5;
  for (const char of `${bot}\u0000${automationId}`) {
    hash ^= char.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % SPREAD_MS;
}

/** The first start after `after`: the cron's next minute in its zone or the one time it names, plus `spread`. Null for
 * an event trigger, one that is off, or a time that has passed. */
export function nextDue(bot: string, automation: Automation, after: number): number | null {
  const { trigger } = automation;
  if (trigger.on === "event" || !automation.enabled) return null;
  const offset = spread(bot, automation.id);
  if (trigger.on === "once") {
    const due = onceAt(trigger) + offset;
    return due > after ? due : null;
  }
  const cron = parseCron(trigger.cron);
  if (typeof cron === "string") return null;
  const minute = nextMinute(cron, trigger.timezone, after - offset);
  return minute === null ? null : minute + offset;
}

/** One run of a schedule. `key` is its turn's id, so an alarm that fires twice makes one turn. `missed` counts due
 * times that also passed while it could not run: they are merged into this run, never replayed one by one. */
export interface ScheduledRun {
  bot: string;
  automation: Automation;
  due: number;
  key: TurnId;
  missed: number;
  next: number | null;
}

/** What the alarm does now: the runs whose time came, each bot's earliest next due afterwards (its `workDueAt`), and
 * when the alarm is next needed. */
export function dueNow(rows: readonly AutomationRow[], now: number): { run: ScheduledRun[]; workDueAt: ReadonlyMap<string, number>; alarmAt: number | null } {
  const run: ScheduledRun[] = [];
  const workDueAt = new Map<string, number>();
  let alarmAt: number | null = null;
  for (const row of rows) {
    let next = row.nextDue;
    if (next === null || !row.automation.enabled) continue;
    if (next <= now) {
      const due = next;
      let missed = 0;
      next = nextDue(row.bot, row.automation, due);
      while (next !== null && next <= now && missed < MAX_MISSED) {
        missed++;
        next = nextDue(row.bot, row.automation, next);
      }
      if (next !== null && next <= now) next = nextDue(row.bot, row.automation, now);
      run.push({ bot: row.bot, automation: row.automation, due, key: runKey(row.bot, row.automation.id, due), missed, next });
    }
    if (next === null) continue;
    workDueAt.set(row.bot, Math.min(workDueAt.get(row.bot) ?? Infinity, next));
    alarmAt = Math.min(alarmAt ?? Infinity, next);
  }
  return { run, workDueAt, alarmAt };
}

/** `r:<bot>:<automation>:<due>`. The bot is part of the key because automation ids are unique only within a bot. */
export function runKey(bot: string, automation: string, due: number): TurnId {
  return `r:${bot}:${automation}:${due}`;
}

const linkedText = (alerts: boolean) => [
  "It belongs to the chat above and runs beside it: do this routine's work alone, and leave what else was asked there to that chat.",
  "What the owner said there about this work holds, also where it came after these instructions.",
  "bucky.read_conversation reads more of that chat.",
  alerts
    ? "Your final reply is posted there when it is news to the owner, so write only the result."
    : "Your final reply is posted there, so write only the result. When there is nothing worth telling the owner, call bucky.finish_silently last, and nothing is posted.",
].join(" ");

/** What a scheduled run's turn says. `chat`: the end of the routine's chat goes ahead of it. */
export function runText(run: Pick<ScheduledRun, "automation" | "due" | "missed">, { chat = null, check = null }: { chat?: { ranAt: number | null } | null; check?: CheckResult | null } = {}): string {
  const { automation: { title, trigger, prompt, alert }, due, missed } = run;
  if (trigger.on === "event") return prompt;
  const at = `${dateText(due, trigger.timezone)}, ${trigger.timezone}`;
  const count = missed >= MAX_MISSED ? `${MAX_MISSED} or more` : String(missed);
  const lead = [
    trigger.on === "once" ? `The time of your one-time routine "${title}" has come (${at}). Do it now.` : `This is a scheduled run of your routine "${title}" (${at}).`,
    missed && `It also covers ${count} earlier ${missed === 1 ? "run" : "runs"} that could not start in time.`,
    chat?.ranAt && `It last ran on ${dateText(chat.ranAt, trigger.timezone)}.`,
    chat && linkedText(!!alert),
    check && checkText(check),
  ];
  return `${lead.filter(Boolean).join(" ")}\n\n${prompt || NO_PROMPT}`;
}

export const NO_PROMPT = "It has no instructions of its own: what its check finds is its whole result.";

/** What the check found can quote others, so it goes apart from this, as information (`checkInfo`). */
export function checkText(check: CheckResult): string {
  if (check.error === undefined) return "Its check found something, which is attached as information.";
  const said = check.output ? " What it said is attached as information." : "";
  const repair = check.repair ? " Then find out why it failed, try a repaired check and save it with change_setting. Change nothing if it only failed in passing." : "";
  return `Its check failed. ${check.error}${said} Do its work yourself this time, without the check.${repair}`;
}

export function checkInfo(title: string, check: CheckResult): Information[] {
  return check.output ? [{ source: `the check of "${title}"`, author: "that program", text: check.output }] : [];
}

const TIME = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-7]|1-5)$/;
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** A schedule in words, for the common shapes; any other cron as itself. */
export function describeSchedule(cron: string): string {
  const pad = (n: string) => n.padStart(2, "0");
  const timed = TIME.exec(cron);
  if (timed) {
    const at = `${pad(timed[2]!)}:${pad(timed[1]!)}`;
    if (timed[3] === "*") return `Every day at ${at}`;
    if (timed[3] === "1-5") return `Weekdays at ${at}`;
    return `Every ${DAY_NAMES[Number(timed[3])]} at ${at}`;
  }
  const hourly = /^(\d{1,2}) \* \* \* \*$/.exec(cron);
  if (hourly) return `Every hour at :${pad(hourly[1]!)}`;
  const minutes = /^\*\/(\d{1,2}) \* \* \* \*$/.exec(cron);
  if (minutes) return `Every ${minutes[1]} minutes`;
  const hours = /^(\d{1,2}) \*\/(\d{1,2}) \* \* \*$/.exec(cron);
  if (hours) return `Every ${hours[2]} hours at :${pad(hours[1]!)}`;
  return `Cron ${cron}`;
}
