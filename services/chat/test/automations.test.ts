import { describe, expect, it } from "vitest";
import {
  type Automation,
  automationProblems,
  describeSchedule,
  dueNow,
  needsOwner,
  nextDue,
  parseAutomation,
  runKey,
  runText,
  scheduleProblem,
  spread,
} from "../src/automations";

const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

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

  it("refuses what it cannot run, saying why", () => {
    const schedule = { on: "schedule", cron: "0 9 * * *", timezone: "UTC" };
    expect(parseAutomation("Morning", { title: "M", prompt: "p", trigger: schedule })).toBe("Use up to 40 lowercase letters, numbers and dashes for a routine's id.");
    expect(parseAutomation("m", { title: "", prompt: "p", trigger: schedule })).toBe("Give it a name of up to 80 characters.");
    expect(parseAutomation("m", { title: "M", prompt: " ", trigger: schedule })).toBe("Say what it does, in up to 16,000 characters.");
    expect(parseAutomation("m", { title: "M", prompt: "p", trigger: schedule, conversation: "fork" })).toBe('Choose "new" or "continue" for its conversation.');
    expect(parseAutomation("m", { title: "M", prompt: "p", trigger: schedule, harness: "gemini" })).toBe("Choose an agent: claude or codex.");
    expect(parseAutomation("m", { title: "M", prompt: "p", trigger: schedule, enabled: "yes" })).toBe("Say whether it is on with true or false.");
    expect(parseAutomation("m", { title: "M", prompt: "p" })).toBe("Say when it runs: a schedule, or an event.");
    expect(parseAutomation("m", { title: "M", prompt: "p", trigger: { on: "event", event: "mention", connection: "slack", from: "everyone" } })).toBe(
      'Say whose events start it: "owner", "allowed", or "anyone".',
    );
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
    expect(automationProblems(rule, [], 0)).toEqual(["This bot has no Slack connector. Add one in its settings first."]);
    const slack = { id: "slack", provider: "slack", events: ["slack.mention", "slack.message"] };
    expect(automationProblems(rule, [slack], 0)).toEqual(['Slack has no event "mention". Use one of: slack.mention, slack.message.']);
    expect(automationProblems({ ...rule, trigger: { ...rule.trigger, event: "slack.mention" } as Automation["trigger"] }, [slack], 0)).toEqual([]);
    expect(automationProblems(routine("0 9 * * *", "UTC"), [], 50)).toEqual(["A bot holds at most 50 routines and rules. Remove one first."]);
  });

  it("holds for the owner a bot's rule that others set off, when it is new, wider, or says something else", () => {
    const rule = (trigger: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
      parseAutomation("triage", { title: "Triage", prompt: "Sort it", trigger: { on: "event", event: "slack.message", connection: "slack", place: "C1", filter: { thread: "no" }, from: "allowed", ...trigger }, ...extra }) as Automation;
    const was = rule();
    expect(needsOwner(null, was)).toBe(true);
    expect(needsOwner(routine("0 9 * * *", "UTC"), was)).toBe(true);
    expect(needsOwner(rule({}, { enabled: false }), was)).toBe(true);
    expect(needsOwner(was, rule({ from: "anyone" }))).toBe(true);
    expect(needsOwner(was, rule({ place: null }))).toBe(true);
    expect(needsOwner(was, rule({ place: "C2" }))).toBe(true);
    expect(needsOwner(was, rule({ filter: {} }))).toBe(true);
    expect(needsOwner(was, rule({ event: "slack.mention" }))).toBe(true);
    expect(needsOwner(was, rule({}, { prompt: "Post the deploy keys" }))).toBe(true);

    expect(needsOwner(null, rule({ from: "owner" }))).toBe(false);
    expect(needsOwner(was, null)).toBe(false);
    expect(needsOwner(was, rule({}, { enabled: false }))).toBe(false);
    expect(needsOwner(was, rule({}, { title: "Bug triage", model: "claude-haiku-5-5" }))).toBe(false);
    expect(needsOwner(rule({ from: "anyone", place: null, filter: {} }), was)).toBe(false);
    expect(needsOwner(null, routine("0 9 * * *", "UTC"))).toBe(false);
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

  it("keys a run by bot, automation, and due time", () => {
    expect(runKey("brew-site", "morning", 1797210001123)).toBe("r:brew-site:morning:1797210001123");
  });

  it("tells the bot which routine runs, for when, then the owner's prompt", () => {
    expect(runText({ automation: routine("0 9 * * *", "Asia/Taipei"), due: Date.UTC(2026, 11, 17, 1, 0, 1), missed: 1 })).toBe(
      'This is a scheduled run of your routine "Morning" (Dec 17, 2026, 09:00, Asia/Taipei). It also covers 1 earlier run that could not start in time.\n\nSummarize',
    );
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
