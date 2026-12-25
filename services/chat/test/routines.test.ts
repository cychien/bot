import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotId } from "../../gateway/src/identity";
import type { Settings } from "../src/config";
import { desk } from "../src/desk";
import { backfillInbox } from "../src/inbox";
import { Box, T0, call, device, fakeWorld, finishSilently, inbox, keepsOneConversation, now, reset, rows, setNow, tick, type World } from "./harness";
import { subscriber } from "./push";

let world: World;

beforeEach(async () => {
  await reset();
  world = fakeWorld();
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

async function continuing(box: Box): Promise<void> {
  const { body } = await change("brew-site", morning());
  await keepsOneConversation("brew-site", "morning");
  await holds(box, body);
}

async function toolCall(turn: string, tool: string, args: object) {
  const response = await call("/v1/box/change", {
    method: "POST", origin: null, headers: { authorization: "Bearer bot-brew" },
    body: JSON.stringify({ turn, id: crypto.randomUUID(), tool, args }),
  });
  return response.json<{ ok: boolean; text: string }>();
}

const report = (turn: string, result: string) => toolCall(turn, "report_condition", { result });

describe("alert delivery", () => {
  it("lets the owner create, keep and remove an alert in chat", async () => {
    const box = await linked();
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "watch", text: "Notify me when a customer wants to cancel." });
    const { turn, session } = box.turns()[0]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: T0 });
    const save = async (change: unknown) => {
      const result = await toolCall(turn, "change_setting", { change });
      expect(result.ok, result.text).toBe(true);
      return (await info("brew-site")).items.find(item => item.kind === "automation")!.body;
    };
    const alert = { when: "A customer wants to cancel" };
    expect(await save(morning({ alert }))).toMatchObject({ alert: { ...alert, repeat: "change" } });
    const patch = (body: object) => ({ op: "put", item: { kind: "automation", key: "morning", body } });
    expect(await save(patch({ title: "Customer requests" }))).toMatchObject({ alert });
    expect(await save(patch({ alert: null }))).not.toHaveProperty("alert");
  });

  it("delivers a one-time alert after the schedule has been removed", async () => {
    const { sub } = await subscriber("https://push.example/phone");
    await desk(env).subscribe(sub, { device: "phone", session: "s_phone" });
    const box = await linked();
    const trigger = { on: "once", inMinutes: 10 };
    const saved = await change("brew-site", morning({ trigger, alert: { when: "Site is up" } }));
    await holds(box, saved.body);
    const due = saved.body.runs[0]!.nextRunAt!;
    await tick(due - T0);
    expect((await info("brew-site")).runs).toEqual([]);
    const { turn, session } = box.turns()[0]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: due });
    expect((await report(turn, "matched")).ok).toBe(true);
    await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "Site is back up.", usage: null, at: due });
    await vi.waitFor(() => expect(world.pushes).toHaveLength(1));
    expect((await inbox()).items).toMatchObject([{ kind: "alert", summary: "Site is back up." }]);
  });

  it("reports a restock once across new sessions, then rearms after a confirmed change", async () => {
    const { sub, read } = await subscriber("https://push.example/phone");
    await desk(env).subscribe(sub, { device: "phone", session: "s_phone" });
    const box = await linked();
    await holds(box, (await change("brew-site", morning({ inbox: false, alert: { when: "Size M is available" } }))).body);
    await tick(DUE - T0);
    const results = ["clear", "matched", "matched", "unknown", "missing", "matched", "clear", "matched"];
    for (const [i, result] of results.entries()) {
      if (i) await tick(DAY);
      const run = box.turns()[i]!;
      expect(run.text).toContain("Size M is available");
      expect(run.text).toContain("report_condition");
      const { turn, session } = run;
      await box.durable({ t: "accepted", turn });
      await box.durable({ t: "started", turn, session: session.id, at: DUE + i * DAY });
      if (result !== "missing") expect((await report(turn, result)).ok).toBe(true);
      if (i === 1) {
        expect((await report(turn, "matched")).ok).toBe(true);
        expect((await report(turn, "clear")).ok).toBe(false);
        expect((await finishSilently(turn)).ok).toBe(false);
      }
      await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: result === "matched" ? "Size M is in stock" : "Checked", usage: null, at: DUE + i * DAY });
    }
    await tick(0);
    const items = (await inbox()).items;
    expect(items.map(i => i.kind)).toEqual(["alert", "notice", "alert"]);
    expect((await inbox("?filter=actions")).items).toMatchObject([{ kind: "notice" }]);
    expect(world.pushes).toHaveLength(3);
    const messages = await Promise.all(world.pushes.map(async p => JSON.parse(await read(p.body))));
    expect(messages.map(m => m.body)).toEqual(["Size M is in stock", expect.stringContaining("verify"), "Size M is in stock"]);
    expect(messages[0].url).toContain(`?message=${items[2]!.id}`);
  });

  it("sends one alert per distinct matching event even when the events finish out of order", async () => {
    const { sub } = await subscriber("https://push.example/phone");
    await desk(env).subscribe(sub, { device: "phone", session: "s_phone" });
    const box = await Box.connect("bot-brew", { caps: ["config", "info"] });
    await desk(env).connectionChanged("brew-site", { id: "slack", provider: "slack", label: "Slack" }, "slack");
    const trigger = { on: "event", event: "slack.message", place: "C1", connection: "slack", from: "anyone", reply: "silent" };
    const saved = await change("brew-site", morning({ trigger, alert: { when: "A customer wants to cancel" } }));
    expect(saved.status, saved.body.error).toBe(200);
    await holds(box, saved.body);
    const event = {
      id: "Ev1", bot: "brew-site" as BotId, connection: "slack", kind: "slack.message" as const, place: "C1", fields: {},
      actor: { id: "U2", name: "Ana", isOwner: false }, text: "Can I close my account?", source: "Slack #customers", reply: null, at: T0,
    };
    const runs = await desk(env).trigger([event, event, { ...event, id: "Ev2" }]);
    expect(runs.map(r => r.runs)).toEqual([1, 0, 1]);
    await tick(0);
    expect(box.turns()).toHaveLength(2);
    for (const { turn, session } of box.turns().reverse()) {
      await box.durable({ t: "accepted", turn });
      await box.durable({ t: "started", turn, session: session.id, at: T0 });
      expect((await report(turn, "urgent")).ok).toBe(false);
      expect((await report(turn, "matched")).ok).toBe(true);
      const edit = { op: "put", item: { kind: "automation", key: "morning", body: { alert: null } } };
      expect(await toolCall(turn, "change_setting", { change: edit })).toMatchObject({ ok: false, text: expect.stringContaining("Only the owner") });
      await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "Cancellation requested", usage: null, at: T0 });
    }
    await vi.waitFor(() => expect(world.pushes).toHaveLength(2));
    expect((await inbox()).items.map(i => i.kind)).toEqual(["alert", "alert"]);
    expect((await inbox("?filter=actions")).items).toEqual([]);
    expect(await rows("SELECT * FROM outbox")).toEqual([]);
  });

  it("ignores obsolete checks and keeps a one-time alert fulfilled across edits and clear results", async () => {
    const box = await linked();
    const alert = { when: "Build is ready", repeat: "once" };
    const save = async (extra: object) => holds(box, (await change("brew-site", morning({ alert, ...extra }))).body);
    await save({ alert: { when: "Tests pass" } });
    await tick(DUE - T0);
    for (const [i, result] of ["matched", "matched", "clear", "matched"].entries()) {
      if (i) await tick(DAY);
      const { turn, session } = box.turns()[i]!;
      await box.durable({ t: "accepted", turn });
      await box.durable({ t: "started", turn, session: session.id, at: DUE + i * DAY });
      expect((await report(turn, result!)).ok).toBe(true);
      if (i === 0) await save({});
      if (i === 2) await save({ title: "Release" });
      await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "", usage: null, at: DUE + i * DAY });
      expect((await inbox()).items).toHaveLength(i === 0 ? 0 : 1);
    }
    expect((await inbox()).items[0]).toMatchObject({ kind: "alert", summary: "Alert matched: Build is ready" });
  });

  it.each([true, false])("keeps a blocking question from generating another warning at completion (dismissed: %s)", async (dismiss) => {
    const { sub } = await subscriber("https://push.example/phone");
    await desk(env).subscribe(sub, { device: "phone", session: "s_phone" });
    const box = await linked();
    await holds(box, (await change("brew-site", morning({ inbox: false, alert: { when: "Order shipped" } }))).body);
    await tick(DUE - T0);
    const { turn, session } = box.turns()[0]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: DUE });
    const seq = await box.durable({ t: "ask", turn, question: "Which order?", options: [], multi: false });
    if (dismiss) expect(await desk(env).cardAction(`q:${turn}:${seq}`, "bucky.resolve", { resolve: "dismissed" })).toEqual({ ok: true });
    await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "Waiting for an order number", usage: null, at: DUE });
    await vi.waitFor(() => expect(world.pushes).toHaveLength(1));
    expect((await inbox()).items).toMatchObject(dismiss ? [] : [{ kind: "question" }]);
  });
});

describe("routines", () => {
  it.each(["empty", "explicit", "error"])("decides completion notifications per run in a continuing session (%s)", async (mode) => {
    const { sub, read } = await subscriber("https://push.example/phone");
    const subscription = { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } };
    expect((await call("/v1/client/push", { method: "POST", session: "cs_phone", body: JSON.stringify({ subscription }) })).ok).toBe(true);
    const box = await linked();
    await continuing(box);
    await tick(DUE - T0);
    const { turn, session } = box.turns()[0]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: DUE });
    if (mode === "error") {
      const phone = await device();
      const [run] = await rows("SELECT tab FROM sessions WHERE id = ?", session.id);
      await phone.send({ t: "focus", bot: "brew-site", tab: String(run!.tab) });
    }
    if (mode !== "empty") expect(await finishSilently(turn)).toMatchObject({ ok: true });
    const outcome = mode === "error" ? { kind: "error" as const, message: "Connection failed" } : { kind: "done" as const };
    const reply = mode === "empty" ? "" : mode === "error" ? "Connection failed" : "No tasks today.";
    await box.durable({ t: "finished", turn, outcome, reply, usage: null, at: DUE });
    await tick(0);
    expect(await rows("SELECT text FROM chat_messages WHERE role = 'bot' AND turn = ?", turn)).toEqual([{ text: reply }]);
    if (mode === "error") {
      expect((await inbox()).items).toMatchObject([{ kind: "error", summary: "Connection failed", read: true }]);
      await vi.waitFor(() => expect(world.pushes).toHaveLength(1));
      expect(JSON.parse(await read(world.pushes[0]!.body)).body).toBe("Connection failed");
      return;
    }
    expect((await inbox()).items).toEqual([]);
    await tick(DAY);
    const next = box.turns()[1]!;
    expect(next.session.id).toBe(session.id);
    await box.durable({ t: "accepted", turn: next.turn });
    await box.durable({ t: "started", turn: next.turn, session: session.id, at: DUE + DAY });
    await box.durable({ t: "finished", turn: next.turn, outcome: { kind: "done" }, reply: "One task due.", usage: null, at: DUE + DAY });
    await tick(0);
    expect(world.pushes).toEqual([]);
    expect(await finishSilently(turn)).toMatchObject({ ok: false });
    expect((await inbox()).items).toMatchObject([{ kind: "routine", summary: "One task due.", read: false }]);
  });

  it("runs a routine at its time in a conversation of its own, beside the owner's", async () => {
    const box = await linked();
    const phone = await device("cs_phone", null, ["info"]);
    const saved = await change("brew-site", morning());
    expect(saved.status, saved.body.error).toBe(200);
    expect(saved.body.runs).toEqual([{ id: "morning", nextRunAt: DUE, lastRunAt: null, tab: null }]);
    await holds(box, saved.body);

    await tick(DUE - T0 - 1_000);
    await phone.send({ t: "send", bot: "brew-site", clientId: "c1", text: "how is the site?" });
    const infos = () => phone.events().filter((e) => e.kind === "info" && e.bot === "brew-site").length;
    const before = infos();
    await tick(1_000);
    expect(infos()).toBe(before + 1);

    expect(box.turns().map((t) => t.turn)).toEqual(["c:c1", `r:brew-site:morning:${DUE}`]);
    expect(await finishSilently("c:c1")).toMatchObject({ ok: false });
    expect((await report("c:c1", "matched")).ok).toBe(false);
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

  it.each(["done", "question", "error", "follow-up"])("archives finished runs unless the owner joined the conversation (%s)", async (result) => {
    const box = await linked();
    const phone = await device("cs_phone", null, ["info"]);
    await holds(box, (await change("brew-site", morning())).body);
    await tick(DUE - T0);
    const { turn, session } = box.turns()[0]!;
    const tab = phone.events().filter((e) => e.kind === "tab" && e.tab.automation === "morning").at(-1)!.tab.id;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: DUE });
    if (result === "question") await box.durable({ t: "ask", turn, question: "Which team?", options: ["Design", "Engineering"], multi: false });
    if (result === "follow-up") await phone.send({ t: "send", bot: "brew-site", tab, clientId: "more", text: "Explain this" });
    const outcome = result === "error" ? { kind: "error" as const, message: "Connection failed" } : { kind: "done" as const };
    await box.durable({ t: "finished", turn, outcome, reply: "Report", usage: null, at: DUE });
    await tick(0);
    const last = phone.events().filter((e) => e.kind === "tab" && e.tab.id === tab).at(-1)!.tab;
    expect(last.closedAt !== null).toBe(result !== "follow-up");
    const kind = result === "question" ? "question" : result === "error" ? "error" : "routine";
    const summary = result === "question" ? "Which team?" : result === "error" ? "Connection failed" : "Report";
    expect((await inbox()).items).toMatchObject([{ tab, kind, read: false, summary }]);
    if (result === "question") {
      await phone.send({ t: "tab", op: "reopen", bot: "brew-site", tab });
      await phone.send({ t: "send", bot: "brew-site", tab, clientId: "answer", text: "Engineering" });
      expect((await inbox()).items).toEqual([]);
      expect(box.turns().at(-1)?.session.id).toBe(session.id);
    }
    if (result === "done") {
      await phone.send({ t: "tab", op: "reopen", bot: "brew-site", tab });
      expect(await rows("SELECT closed_at FROM tabs WHERE automation = 'morning'")).toEqual([{ closed_at: null }]);
      expect(await rows("SELECT text FROM chat_messages WHERE role = 'bot'")).toContainEqual({ text: "Report" });
    }
  });

  it("archives the next scheduled run in a continuing session after yesterday's follow-up", async () => {
    const box = await linked();
    const phone = await device();
    await continuing(box);
    async function finish(reply: string, at: number) {
      const { turn, session } = box.turns().at(-1)!;
      await box.durable({ t: "accepted", turn });
      await box.durable({ t: "started", turn, session: session.id, at });
      await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply, usage: null, at });
    }
    await tick(DUE - T0);
    await finish("First report", DUE);
    const { tab } = (await inbox()).items[0]!;
    await phone.send({ t: "tab", op: "reopen", bot: "brew-site", tab });
    await phone.send({ t: "send", bot: "brew-site", tab, clientId: "why", text: "What changed?" });
    await finish("More detail", DUE);
    expect(await rows("SELECT closed_at FROM tabs WHERE automation = 'morning'")).toEqual([{ closed_at: null }]);
    await tick(DAY);
    await finish("Second report", DUE + DAY);
    expect((await inbox()).items).toMatchObject([{ tab, summary: "Second report" }, { tab, summary: "First report" }]);
    expect(await rows("SELECT closed_at FROM tabs WHERE automation = 'morning'")).toEqual([{ closed_at: expect.any(Number) }]);
  });

  it("keeps each summary in a continuing conversation, including on a fresh device, and reads only the clicked result", async () => {
    const box = await linked();
    const phone = await device();
    await continuing(box);
    for (let day = 0; day < 2; day++) {
      await tick(day ? DAY : DUE - T0);
      const { turn, session } = box.turns().at(-1)!;
      await box.durable({ t: "accepted", turn });
      await box.durable({ t: "started", turn, session: session.id, at: DUE + day * DAY });
      const finished = { t: "finished" as const, turn, outcome: { kind: "done" as const }, reply: `**${day + 2} tasks**\n\n- [Review](https://example.com)\n- Plan`, usage: null, at: DUE + day * DAY };
      const seq = await box.durable(finished);
      await box.send({ ...finished, seq });
    }
    const laptop = await device();
    expect(laptop.frames[0]).toMatchObject({ inboxUnread: 2 });
    const { items } = await inbox();
    expect(items).toMatchObject([
      { summary: "3 tasks\n• Review\n• Plan", read: false, title: "Morning brief" },
      { summary: "2 tasks\n• Review\n• Plan", read: false },
    ]);
    const [{ id, tab }, previous] = items;
    expect(previous.tab).toBe(tab);
    expect((await inbox("?filter=actions")).items).toEqual([]);
    expect((await inbox(`?before=${id}`)).items).toEqual([previous]);
    await phone.send({ t: "inbox-read", id, through: false });
    expect((await inbox()).items).toEqual([{ ...items[0], read: true }, previous]);
    expect(laptop.events().at(-1)).toMatchObject({ kind: "inbox", unread: 1 });
    await laptop.send({ t: "inbox-read", id, through: true });
    expect((await inbox()).items.every(item => item.read)).toBe(true);
    await phone.send({ t: "tab", op: "delete", bot: "brew-site", tab });
    expect((await inbox()).items).toEqual([]);
  });

  it("backfills previous reports as read without surfacing silent runs or splitting a report into multiple items", async () => {
    const box = await linked();
    await holds(box, (await change("brew-site", morning())).body);
    for (let day = 0; day < 2; day++) {
      await tick(day ? DAY : DUE - T0);
      const { turn, session } = box.turns().at(-1)!;
      await box.durable({ t: "accepted", turn });
      await box.durable({ t: "started", turn, session: session.id, at: DUE + day * DAY });
      if (day) await finishSilently(turn);
      await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: day ? "Nothing changed" : "Report", usage: null, at: DUE + day * DAY });
    }
    await runInDurableObject(desk(env), (_, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE chat_messages SET inbox = NULL");
      sql.exec(`INSERT INTO chat_messages (bot, tab, session, role, text, turn, outcome, at)
        SELECT bot, tab, session, role, 'Part two', turn, outcome, at FROM chat_messages WHERE text = 'Report'`);
      backfillInbox(sql);
    });
    expect((await inbox()).items).toMatchObject([{ summary: "Report", kind: "routine", read: true }]);
  });

  it("keeps a background run out of Inbox even if the settings change while it runs", async () => {
    const { sub } = await subscriber("https://push.example/phone");
    await desk(env).subscribe(sub, { device: "phone", session: "s_phone" });
    const box = await linked();
    await holds(box, (await change("brew-site", morning({ inbox: false }))).body);
    await tick(DUE - T0);
    const { turn, session } = box.turns()[0]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: DUE });
    await holds(box, (await change("brew-site", morning({ inbox: true }))).body);
    await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "Logged.", usage: null, at: DUE });
    await tick(0);
    expect(world.pushes).toEqual([]);
    expect((await inbox()).items).toEqual([]);
    expect(await rows("SELECT closed_at FROM tabs WHERE automation = 'morning'")).toEqual([{ closed_at: expect.any(Number) }]);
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
    await continuing(box);
    await tick(DUE - T0);
    await tick(DAY);
    const runs = await rows("SELECT turns.id, sessions.tab FROM turns JOIN sessions ON sessions.id = turns.session WHERE turns.id LIKE 'r:%' ORDER BY turns.queued_at");
    expect(runs.map((r) => r.id)).toEqual([`r:brew-site:morning:${DUE}`, `r:brew-site:morning:${DUE + DAY}`]);
    expect(new Set(runs.map((r) => r.tab)).size).toBe(1);
  });

  it("tells how long its last runs took", async () => {
    const box = await linked();
    await holds(box, (await change("brew-site", morning())).body);
    await holds(box, (await change("brew-site", { ...morning(), item: { ...morning().item, key: "morning-two" } })).body);
    for (const [day, took] of [900_000, 1_000, 2_000, 3_000, 4_000, 5_000].entries()) {
      const seen = box.turns().length;
      await tick(T0 + day * DAY + 6 * MINUTE - now());
      for (const { turn, session } of box.turns().slice(seen)) {
        await box.durable({ t: "started", turn, session: session.id, at: now() });
        await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "Done.", usage: null, at: now() + (turn.includes("two") ? 60_000 : took) });
      }
    }
    expect((await info("brew-site")).runs.map((run) => [run.id, run.tookMs])).toEqual([["morning", 3_000], ["morning-two", 60_000]]);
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

  it("tells the pool of no answer to wait on after a run, even with the bot in front of a person", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    const box = await linked();
    await box.send({ t: "busy", why: [] });
    await holds(box, (await change("brew-site", morning())).body);
    const phone = await device();
    await phone.send({ t: "focus", bot: "brew-site" });
    await tick(DUE - T0);
    const { turn, session } = box.turns()[0]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: DUE });
    await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "Done.", usage: null, at: DUE });
    const reports = (await pool().poolSeen()).filter((c) => c.op === "report").map((c) => c.report as { busy: string[]; answeredAt: number | null });
    expect(reports.some((r) => r.busy.includes("turn"))).toBe(true);
    expect(reports.at(-1)).toMatchObject({ busy: [], answeredAt: null });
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
    expect(await change("brew-site", rule)).toMatchObject({ status: 400, body: { error: "This bot has no Slack connector. Connect it in Bot info > Connections first." } });
    expect((await change("brew-site", morning({ trigger: { on: "schedule", cron: "*/2 * * * *", timezone: "UTC" } }))).body.error).toBe("A routine runs at most every 5 minutes.");
    expect((await change("*", morning())).body.error).toBe("Only the role and skills can be shared.");
  });
});
