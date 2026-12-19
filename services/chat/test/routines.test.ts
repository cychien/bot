import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "../src/config";
import { desk } from "../src/desk";
import { Box, T0, call, device, fakeWorld, reset, rows, setNow, tick } from "./harness";

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const MINUTE = 60_000;
const DAY = 86_400_000;
/** brew-site's "morning" starts this long after its minute (automations.ts `spread`). */
const SPREAD = 1123;
/** "5 1 * * *" in UTC, the first time after T0 (01:00 UTC). */
const DUE = T0 + 5 * MINUTE + SPREAD;

const pool = () => env.GATEWAY as unknown as { usePool(answers: unknown): Promise<void>; poolSeen(): Promise<Record<string, unknown>[]> };

const infoPath = (scope: string) => `/v1/client/bots/${encodeURIComponent(scope)}/info`;

async function info(scope: string): Promise<Settings> {
  return (await call(infoPath(scope), { session: "cs_phone" })).json();
}

async function change(scope: string, body: unknown): Promise<{ status: number; body: Settings & { error?: string } }> {
  const base = (await info(scope)).rev;
  const res = await call(infoPath(scope), { session: "cs_phone", method: "POST", body: JSON.stringify({ request: crypto.randomUUID(), base, change: body }) });
  return { status: res.status, body: await res.json() };
}

const morning = (extra: Record<string, unknown> = {}) => ({
  op: "put",
  item: { kind: "automation", key: "morning", body: { title: "Morning brief", prompt: "Summarize the inbox", trigger: { on: "schedule", cron: "5 1 * * *", timezone: "UTC" }, ...extra } },
});

/** A box that takes settings, holding every revision the Desk names. */
async function linked(): Promise<Box> {
  const box = await Box.connect("bot-brew", { caps: ["config"] });
  await tick(0);
  return box;
}

async function holds(box: Box, settings: Settings): Promise<void> {
  if (!settings.synced) await box.send({ t: "synced", rev: settings.rev, ok: true, detail: null });
}

describe("routines", () => {
  it("runs a routine at its time in a conversation of its own, beside the owner's", async () => {
    const box = await linked();
    const phone = await device("cs_phone", null, ["info"]);
    const saved = await change("brew-site", morning());
    expect(saved.status).toBe(200);
    expect(saved.body.runs).toEqual([{ id: "morning", nextRunAt: DUE, lastRunAt: null, tab: null }]);
    await holds(box, saved.body);

    await tick(DUE - T0 - 1_000);
    await phone.send({ t: "send", bot: "brew-site", clientId: "c1", text: "how is the site?" });
    const infos = () => phone.events().filter((e) => e.kind === "info" && e.bot === "brew-site").length;
    const before = infos();
    await tick(1_000);
    expect(infos()).toBe(before + 1);

    expect(box.turns().map((t) => t.turn)).toEqual(["c:c1", `r:brew-site:morning:${DUE}`]);
    const run = box.turns()[1]!;
    expect(run.text).toBe('This is a scheduled run of your routine "Morning brief" (Dec 7, 2093, 01:05, UTC).\n\nSummarize the inbox');
    expect(run.session.id).not.toBe(box.turns()[0]!.session.id);

    const tabs = await rows("SELECT id, title, automation FROM tabs WHERE automation IS NOT NULL");
    expect(tabs.map((t) => [t.title, t.automation])).toEqual([["Morning brief", "morning"]]);
    const opened = phone.events().filter((e) => e.kind === "tab" && e.tab.automation === "morning").at(-1)!.tab;
    expect(opened).toMatchObject({ id: tabs[0]!.id, title: "Morning brief", running: true });
    expect(phone.lines("brew-site").filter(([role]) => role === "note")).toEqual([["note", "Morning brief · scheduled run"]]);

    const after = await info("brew-site");
    expect(after.runs).toEqual([{ id: "morning", nextRunAt: DUE + DAY, lastRunAt: DUE, tab: tabs[0]!.id }]);
  });

  it("makes one run of a due time, even if its turn was already made", async () => {
    const box = await linked();
    await holds(box, (await change("brew-site", morning())).body);
    await tick(DUE - T0);
    await runInDurableObject(desk(env), (_, state) => state.storage.sql.exec("UPDATE automations SET next_due = ?", DUE));
    await runDurableObjectAlarm(desk(env));
    await tick(0);
    expect(box.turns().map((t) => t.turn)).toEqual([`r:brew-site:morning:${DUE}`]);
    expect(await rows("SELECT COUNT(*) AS n FROM tabs WHERE automation = 'morning'")).toEqual([{ n: 1 }]);
    expect(await rows("SELECT next_due FROM automations")).toEqual([{ next_due: DUE + DAY }]);
  });

  it("carries a continuing routine's conversation from run to run", async () => {
    const box = await linked();
    await holds(box, (await change("brew-site", morning({ conversation: "continue" }))).body);
    await tick(DUE - T0);
    await tick(DAY);
    const runs = await rows("SELECT turns.id, sessions.tab FROM turns JOIN sessions ON sessions.id = turns.session WHERE turns.id LIKE 'r:%' ORDER BY turns.queued_at");
    expect(runs.map((r) => r.id)).toEqual([`r:brew-site:morning:${DUE}`, `r:brew-site:morning:${DUE + DAY}`]);
    expect(new Set(runs.map((r) => r.tab)).size).toBe(1);
  });

  it("merges the runs a stopped clock missed into one, saying how many", async () => {
    const box = await linked();
    await holds(box, (await change("brew-site", morning())).body);
    setNow(DUE + 2 * DAY + MINUTE);
    await tick(0);
    expect(box.turns().map((t) => [t.turn, t.text.split("\n")[0]])).toEqual([
      [`r:brew-site:morning:${DUE}`, 'This is a scheduled run of your routine "Morning brief" (Dec 7, 2093, 01:05, UTC). It also covers 2 earlier runs that could not start in time.'],
    ]);
    expect(await rows("SELECT next_due FROM automations")).toEqual([{ next_due: DUE + 3 * DAY }]);
  });

  it("tells the pool when the bot's next routine is due, so the pool wakes it ahead", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    await linked();
    await change("brew-site", morning());
    await tick(0);
    const reports = (await pool().poolSeen()).filter((c) => c.op === "report").map((c) => (c.report as { workDueAt: number | null }).workDueAt);
    expect(reports.at(-1)).toBe(DUE);
  });

  it("pauses, undoes, and removes a routine through its versions", async () => {
    const box = await linked();
    await change("brew-site", morning());
    const paused = await change("brew-site", morning({ enabled: false }));
    expect(paused.body.runs).toEqual([{ id: "morning", nextRunAt: null, lastRunAt: null, tab: null }]);
    await holds(box, paused.body);
    await tick(DUE - T0);
    expect(box.turns()).toEqual([]);

    const undone = await change("brew-site", { op: "undo", id: paused.body.history[0]!.id });
    expect(undone.body.runs).toEqual([{ id: "morning", nextRunAt: DUE + DAY, lastRunAt: null, tab: null }]);
    expect(undone.body.history[0]).toMatchObject({ kind: "automation", key: "morning", undoes: paused.body.history[0]!.id });

    const removed = await change("brew-site", { op: "remove", kind: "automation", key: "morning" });
    expect(removed.body.runs).toEqual([]);
    expect(removed.body.items.filter((i) => i.kind === "automation")).toEqual([]);
    expect((await change("brew-site", { op: "remove", kind: "automation", key: "morning" })).body.error).toBe("There is no routine named morning.");
  });

  it("refuses a rule on a connector the bot lacks, a routine more often than every 5 minutes, and a shared routine", async () => {
    await linked();
    const rule = { op: "put", item: { kind: "automation", key: "triage", body: { title: "Triage", prompt: "Sort it", trigger: { on: "event", event: "mention", connection: "slack" } } } };
    expect(await change("brew-site", rule)).toMatchObject({ status: 400, body: { error: "This bot has no Slack connector. Add one in its settings first." } });
    expect((await change("brew-site", morning({ trigger: { on: "schedule", cron: "*/2 * * * *", timezone: "UTC" } }))).body.error).toBe("A routine runs at most every 5 minutes.");
    expect((await change("*", morning())).body.error).toBe("Only instructions and skills can be shared.");
  });
});
