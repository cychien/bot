import { describe, expect, it } from "vitest";
import {
  type Automation,
  automationProblems,
  describeSchedule,
  describeTrigger,
  dueNow,
  nextDue,
  onceAt,
  parseAutomation,
  runKey,
  runText,
  scheduleProblem,
  sendsToInbox,
  spread,
} from "../src/automations";

const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
/** 21:47:30 on Dec 23 in Taipei. */
const NOW = Date.UTC(2026, 11, 23, 13, 47, 30);
const TAIPEI = { now: NOW, timezone: "Asia/Taipei" };

function once(trigger: Record<string, unknown>, clock: { now: number; timezone: string | null } = TAIPEI) {
  const parsed = parseAutomation("later", { title: "Weather", prompt: "Check it", trigger: { on: "once", ...trigger } }, clock);
  return typeof parsed === "string" ? parsed : (parsed.trigger as Extract<Automation["trigger"], { on: "once" }>);
}

function routine(cron: string, timezone: string, id = "morning", extra: Record<string, unknown> = {}): Automation {
  const parsed = parseAutomation(id, { title: "Morning", prompt: "Summarize", trigger: { on: "schedule", cron, timezone }, ...extra });
  if (typeof parsed === "string") throw new Error(parsed);
  return parsed;
}

describe("parsing an automation", () => {
  it("fills the defaults and keeps the owner's words", () => {
    expect(parseAutomation("morning", { title: " Morning brief ", prompt: " Summarize my inbox ", trigger: { on: "schedule", cron: "0  9 * * *", timezone: "Asia/Taipei" } })).toEqual({
      id: "morning",
      title: "Morning brief",
      trigger: { on: "schedule", cron: "0 9 * * *", timezone: "Asia/Taipei" },
      prompt: "Summarize my inbox",
      conversation: "new",
      harness: null,
      model: null,
      effort: null,
      enabled: true,
    });
  });

  it("validates conditional alerts separately from quiet Inbox results", () => {
    const monitor = routine("0 9 * * *", "UTC", "stock", { alert: { when: "  Back in stock  " } });
    expect(monitor.alert).toEqual({ when: "Back in stock", repeat: "change" });
    expect(sendsToInbox(monitor)).toBe(false);
    expect(sendsToInbox({ ...monitor, inbox: true })).toBe(true);
    for (const alert of [true, { when: " " }, { when: "x".repeat(501) }, { when: "Ready", repeat: "always" }]) {
      expect(typeof parseAutomation("stock", { ...monitor, alert })).toBe("string");
    }
  });

  it("refuses what it cannot run, saying why", () => {
    const schedule = { on: "schedule", cron: "0 9 * * *", timezone: "UTC" };
    expect(parseAutomation("Morning", { title: "M", prompt: "p", trigger: schedule })).toBe("Use up to 40 lowercase letters, numbers and dashes for a routine's id.");
    expect(parseAutomation("m", { title: "", prompt: "p", trigger: schedule })).toBe("Give it a name of up to 80 characters.");
    expect(parseAutomation("m", { title: "M", prompt: " ", trigger: schedule })).toBe("Say what it does, in up to 16,000 characters.");
    expect(parseAutomation("m", { title: "M", prompt: "p", trigger: schedule, conversation: "fork" })).toBe('Choose "here" or "new" for its conversation.');
    expect(parseAutomation("m", { title: "M", prompt: "p", trigger: schedule, harness: "gemini" })).toBe("Choose an agent: claude or codex.");
    expect(parseAutomation("m", { title: "M", prompt: "p", trigger: schedule, enabled: "yes" })).toBe("Say whether it is on with true or false.");
    expect(parseAutomation("m", { title: "M", prompt: "p" })).toBe("Say when it runs: a schedule, one time, or an event.");
    expect(parseAutomation("m", { title: "M", prompt: "p", trigger: { on: "schedule", cron: "0 9 * * *" } })).toBe("A schedule needs a cron and a timezone.");
    expect(parseAutomation("m", { title: "M", prompt: "p", trigger: { on: "once", inMinutes: 5 }, enabled: false })).toBe("A one-time routine cannot be paused. Remove it instead.");
    expect(parseAutomation("m", { title: "M", prompt: "p", trigger: { on: "event", event: "mention", connection: "slack", from: "everyone" } })).toBe(
      'Say whose events start it: "owner", "allowed", or "anyone".',
    );
  });

  it("reads a schedule without a timezone in the owner's own", () => {
    expect(parseAutomation("m", { title: "M", prompt: "p", trigger: { on: "schedule", cron: "0 9 * * *" } }, TAIPEI)).toMatchObject({ trigger: { on: "schedule", cron: "0 9 * * *", timezone: "Asia/Taipei" } });
  });

  it("keeps one time as a wall clock, however it was said", () => {
    expect(once({ at: "2026-12-24T15:00" })).toEqual({ on: "once", at: "2026-12-24T15:00", timezone: "Asia/Taipei" });
    expect(once({ at: "2026-12-24 15:00:00", timezone: "Europe/London" })).toEqual({ on: "once", at: "2026-12-24T15:00", timezone: "Europe/London" });
    expect(once({ at: "2026-12-24T07:00:00.000Z" })).toEqual({ on: "once", at: "2026-12-24T15:00", timezone: "Asia/Taipei" });
    expect(once({ at: "2026-12-24T16:00+09:00" }, { now: NOW, timezone: null })).toEqual({ on: "once", at: "2026-12-24T07:00", timezone: "UTC" });
    expect(once({ inMinutes: 10 })).toEqual({ on: "once", at: "2026-12-23T21:57:30", timezone: "Asia/Taipei" });
    expect(once({ inMinutes: 10 }, { now: NOW, timezone: null })).toEqual({ on: "once", at: "2026-12-23T13:57:30", timezone: "UTC" });
    expect(once({ at: "2026-12-24T15:00", inMinutes: 0.5 })).toEqual({ on: "once", at: "2026-12-23T21:48", timezone: "Asia/Taipei" });
    expect(parseAutomation("later", { title: "W", prompt: "p", trigger: { on: "once", inMinutes: 10 } }, TAIPEI)).toMatchObject({ conversation: "continue" });
  });

  it("names what is wrong with one time", () => {
    expect(once({})).toBe("Say when with at, a wall-clock time such as 2026-12-24T15:00, or with inMinutes, a number of minutes from now.");
    expect(once({ at: "tomorrow" })).toBe("Say when with at, a wall-clock time such as 2026-12-24T15:00, or with inMinutes, a number of minutes from now.");
    expect(once({ at: "2026-02-30T10:00" })).toBe("2026-02-30T10:00 is not a real date and time.");
    expect(once({ at: "2026-12-24T24:00" })).toBe("2026-12-24T24:00 is not a real date and time.");
    expect(once({ at: "2026-12-24T15:00" }, { now: NOW, timezone: null })).toBe("Say which timezone the time is in, such as Asia/Taipei.");
    expect(once({ at: "2026-12-24T15:00", timezone: "Taipei" })).toBe("Taipei is not a timezone. Use one such as Asia/Taipei or Europe/London.");
    for (const inMinutes of [0, -5, Infinity, "10", 600_000]) expect(once({ inMinutes })).toBe("inMinutes is how many minutes from now, up to a year.");
    const passed = parseAutomation("later", { title: "W", prompt: "p", trigger: { on: "once", at: "2026-12-23T15:00" } }, TAIPEI) as Automation;
    expect(automationProblems(passed, [], 0, NOW)).toEqual(["2026-12-23T15:00 has already passed: it is 2026-12-23T21:47:30 in Asia/Taipei. Choose a later time."]);
    expect(automationProblems(passed, [], 0, NOW - 86_400_000)).toEqual([]);
  });

  it("names what is wrong with a schedule", () => {
    expect(scheduleProblem("*/5 * * * *", "UTC")).toBe(null);
    expect(scheduleProblem("0,58 9 * * *", "UTC")).toBe(null);
    expect(scheduleProblem("*/4 * * * *", "UTC")).toBe("A routine runs at most every 5 minutes.");
    expect(scheduleProblem("0,58 9,10 * * *", "UTC")).toBe("A routine runs at most every 5 minutes.");
    expect(scheduleProblem("0 0 31 2 *", "UTC")).toBe("That schedule never comes.");
    expect(scheduleProblem("0 9 * *", "UTC")).toBe("A schedule is five fields: minute, hour, day of month, month, day of week.");
    expect(scheduleProblem("0 25 * * *", "UTC")).toBe('"25" is not a valid hour.');
    expect(scheduleProblem("0 9 * * *", "Mars/Base")).toBe("Mars/Base is not a timezone. Use one such as Asia/Taipei or Europe/London.");
    expect(scheduleProblem("0 9 * jan-mar mon-fri", "UTC")).toBe(null);
  });

  it("refuses a rule on a connection the bot does not have, and a 51st automation", () => {
    const rule = parseAutomation("triage", { title: "Triage", prompt: "Sort it", trigger: { on: "event", event: "mention", connection: "slack" } }) as Automation;
    expect(automationProblems(rule, [], 0, NOW)).toEqual(["This bot has no Slack connector. Connect it in Bot info > Connections first."]);
    const slack = { id: "slack", provider: "slack", events: ["slack.mention", "slack.message"] };
    expect(automationProblems(rule, [slack], 0, NOW)).toEqual(['Slack has no event "mention". Use one of: slack.mention, slack.message.']);
    expect(automationProblems({ ...rule, trigger: { ...rule.trigger, event: "slack.mention" } as Automation["trigger"] }, [slack], 0, NOW)).toEqual([]);
    expect(automationProblems(routine("0 9 * * *", "UTC"), [], 50, NOW)).toEqual(["A bot holds at most 50 routines and rules. Remove one first."]);
  });

  it("refuses a filter on a field that the event never has, except one saved before", () => {
    const connections = [
      { id: "slack", provider: "slack", events: ["slack.mention", "slack.message"] },
      { id: "typeform", provider: "webhook", events: ["webhook.received"] },
    ];
    const posts = (filter: Record<string, string>, extra: Record<string, unknown> = {}) =>
      parseAutomation("ana", { title: "Ana", prompt: "Read it", trigger: { on: "event", event: "slack.message", connection: "slack", place: "C1", filter, ...extra } }) as Automation;
    const refused = ["Nothing would match: slack.message has no channel_id or sender to filter by, only user_id, channel_name, thread, ts, thread_ts."];
    expect(automationProblems(posts({ user_id: "U1", thread: "no" }), connections, 0, NOW)).toEqual([]);
    expect(automationProblems(posts({ channel_id: "C1", sender: "Ana", thread: "no" }), connections, 0, NOW)).toEqual(refused);
    expect(automationProblems(posts({ "data.status": "paid" }, { event: "webhook.received", connection: "typeform", place: null }), connections, 0, NOW)).toEqual([]);
    const before = posts({ channel_id: "C1" }).trigger;
    expect(automationProblems(posts({ channel_id: "C2" }), connections, 1, NOW, before)).toEqual([]);
    expect(automationProblems(posts({ channel_id: "C2", sender: "Ana" }), connections, 1, NOW, before)).toEqual([expect.stringContaining("has no sender to filter by")]);
  });

  it("rejects unknown event reply modes", () => {
    expect(parseAutomation("triage", {
      title: "Triage", prompt: "Sort it", trigger: { on: "event", event: "slack.message", connection: "slack", reply: "private" },
    })).toBe("Choose silent or thread for reply.");
  });
});

describe("when a routine runs", () => {
  it("spreads starts by a stable hash under two seconds", () => {
    expect([spread("brew-site", "morning"), spread("brew-site", "evening"), spread("garden", "morning")]).toEqual([1123, 331, 1796]);
  });

  it("runs at the cron's next minute in its own zone, plus its spread", () => {
    const morning = routine("0 9 * * *", "Asia/Taipei");
    expect(iso(nextDue("brew-site", morning, Date.UTC(2026, 11, 17, 0, 0)))).toBe("2026-12-17T01:00:01.123Z");
    expect(iso(nextDue("brew-site", morning, Date.UTC(2026, 11, 17, 1, 0, 1, 123)))).toBe("2026-12-18T01:00:01.123Z");
    expect(iso(nextDue("x", routine("0 9 * * 1-5", "Europe/London"), Date.UTC(2026, 11, 18, 10)))).toBe("2026-12-21T09:00:01.311Z");
    expect(iso(nextDue("x", routine("0 0 29 2 *", "UTC"), Date.UTC(2026, 0, 1)))).toBe("2028-02-29T00:00:01.311Z");
  });

  it("runs on either day field when both are set, as cron does", () => {
    const either = routine("0 8 1 * 1", "UTC");
    expect(iso(nextDue("x", either, Date.UTC(2026, 11, 17)))).toBe("2026-12-21T08:00:01.311Z");
    expect(iso(nextDue("x", either, Date.UTC(2026, 11, 29)))).toBe("2027-01-01T08:00:01.311Z");
  });

  it("runs once across a clock change: a skipped minute when the clocks reach it, a repeated one the first time", () => {
    const skipped = routine("30 2 * * *", "America/New_York");
    expect(iso(nextDue("x", skipped, Date.UTC(2027, 2, 13, 12)))).toBe("2027-03-14T07:30:01.311Z");
    expect(iso(nextDue("x", skipped, Date.UTC(2027, 2, 14, 12)))).toBe("2027-03-15T06:30:01.311Z");
    const repeated = routine("30 1 * * *", "America/New_York");
    const first = nextDue("x", repeated, Date.UTC(2027, 10, 6, 12))!;
    expect(iso(first)).toBe("2027-11-07T05:30:01.311Z");
    expect(iso(nextDue("x", repeated, first))).toBe("2027-11-08T06:30:01.311Z");
    expect(iso(nextDue("x", routine("30 1 * * *", "Europe/London"), Date.UTC(2026, 9, 24, 12)))).toBe("2026-10-25T00:30:01.311Z");
  });

  it("does not run one that is off", () => {
    expect(nextDue("x", routine("0 9 * * *", "UTC", "morning", { enabled: false }), Date.UTC(2026, 0, 1))).toBe(null);
  });

  it("merges the times it missed into one run, keyed by its first due time", () => {
    const morning = routine("0 9 * * *", "Asia/Taipei");
    const due = Date.UTC(2026, 11, 14, 1, 0, 1, 123);
    const now = Date.UTC(2026, 11, 17, 1, 0, 5);
    const { run, workDueAt, alarmAt } = dueNow([{ bot: "brew-site", automation: morning, nextDue: due, tab: null, lastRunAt: null }], now);
    expect(run.map((r) => ({ key: r.key, missed: r.missed, next: iso(r.next) }))).toEqual([{ key: "r:brew-site:morning:1797210001123", missed: 3, next: "2026-12-18T01:00:01.123Z" }]);
    expect([...workDueAt].map(([bot, at]) => [bot, iso(at)])).toEqual([["brew-site", "2026-12-18T01:00:01.123Z"]]);
    expect(iso(alarmAt)).toBe("2026-12-18T01:00:01.123Z");
  });

  it("stops counting at a hundred missed runs and goes on from now", () => {
    const often = routine("*/5 * * * *", "UTC", "often");
    const now = Date.UTC(2026, 0, 1);
    const { run } = dueNow([{ bot: "b", automation: often, nextDue: now - 30 * 86_400_000, tab: null, lastRunAt: null }], now);
    expect(run.map((r) => [r.missed, iso(r.next)])).toEqual([[100, "2026-01-01T00:00:00.161Z"]]);
    expect(runText(run[0]!)).toContain("It also covers 100 or more earlier runs that could not start in time.");
  });

  it("leaves rows that are not due for later, and reports each bot's earliest", () => {
    const morning = routine("0 9 * * *", "UTC");
    const evening = routine("0 18 * * *", "UTC", "evening");
    const rows = [
      { bot: "a", automation: morning, nextDue: Date.UTC(2026, 0, 2, 9), tab: null, lastRunAt: null },
      { bot: "a", automation: evening, nextDue: Date.UTC(2026, 0, 1, 18), tab: null, lastRunAt: null },
      { bot: "b", automation: morning, nextDue: null, tab: null, lastRunAt: null },
    ];
    const { run, workDueAt, alarmAt } = dueNow(rows, Date.UTC(2026, 0, 1, 12));
    expect(run).toEqual([]);
    expect([...workDueAt].map(([bot, at]) => [bot, iso(at)])).toEqual([["a", "2026-01-01T18:00:00.000Z"]]);
    expect(iso(alarmAt)).toBe("2026-01-01T18:00:00.000Z");
  });

  it("runs a one-time routine at its time, never again, and late when the clock was stopped", () => {
    const later = { ...routine("0 9 * * *", "UTC", "later"), trigger: once({ at: "2026-12-24T15:00" }) as Automation["trigger"] };
    const due = Date.UTC(2026, 11, 24, 7) + spread("brew-site", "later");
    expect(iso(nextDue("brew-site", later, NOW))).toBe(iso(due));
    expect(nextDue("brew-site", later, due)).toBe(null);
    const row = { bot: "brew-site", automation: later, nextDue: due, tab: null, lastRunAt: null };
    expect(dueNow([row], due - 1)).toMatchObject({ run: [], alarmAt: due });
    expect(dueNow([row], due + 86_400_000)).toEqual({ run: [{ bot: "brew-site", automation: later, due, key: runKey("brew-site", "later", due), missed: 0, next: null }], workDueAt: new Map(), alarmAt: null });
  });

  it("reads one time across a clock change: a skipped one when the clocks reach it, a repeated one the first time", () => {
    expect(iso(onceAt({ at: "2026-03-29T01:30", timezone: "Europe/London" }))).toBe("2026-03-29T01:30:00.000Z");
    expect(iso(onceAt({ at: "2026-10-25T01:30", timezone: "Europe/London" }))).toBe("2026-10-25T00:30:00.000Z");
  });

  it("keys a run by bot, automation, and due time", () => {
    expect(runKey("brew-site", "morning", 1797210001123)).toBe("r:brew-site:morning:1797210001123");
  });

  it("tells the bot which routine runs, for when, then the owner's prompt", () => {
    expect(runText({ automation: routine("0 9 * * *", "Asia/Taipei"), due: Date.UTC(2026, 11, 17, 1, 0, 1), missed: 1 })).toBe(
      'This is a scheduled run of your routine "Morning" (Dec 17, 2026, 09:00, Asia/Taipei). It also covers 1 earlier run that could not start in time.\n\nSummarize',
    );
  });

  it("tells the bot its one-time routine's time has come", () => {
    const later = { ...routine("0 9 * * *", "UTC"), trigger: once({ at: "2026-12-24T15:00" }) as Automation["trigger"] };
    expect(runText({ automation: later, due: Date.UTC(2026, 11, 24, 7, 0, 1), missed: 0 })).toBe(
      'The time of your one-time routine "Morning" has come (Dec 24, 2026, 15:00, Asia/Taipei). Do it now.\n\nSummarize',
    );
    expect(describeTrigger(later.trigger)).toBe("Once on Dec 24, 2026, 15:00, Asia/Taipei");
    expect(describeTrigger({ on: "schedule", cron: "0 9 * * *", timezone: "UTC" })).toBe("Every day at 09:00, UTC");
  });

  it("says a schedule in words for the common shapes", () => {
    expect(["0 9 * * *", "30 7 * * 1-5", "0 18 * * 5", "15 * * * *", "*/30 * * * *", "0 */6 * * *", "0 9 1 * *"].map(describeSchedule)).toEqual([
      "Every day at 09:00",
      "Weekdays at 07:30",
      "Every Friday at 18:00",
      "Every hour at :15",
      "Every 30 minutes",
      "Every 6 hours at :00",
      "Cron 0 9 1 * *",
    ]);
  });
});
