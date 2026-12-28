import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorEvent } from "../../gateway/src/connector";
import type { BotId } from "../../gateway/src/identity";
import { type Automation, automationProblems, describeTrigger, isTimeUp, dueNow, nextDue, parseAutomation, sendsToInbox, spread } from "../src/automations";
import type { TabView, TabWait } from "../src/clientwire";
import type { Settings } from "../src/config";
import { desk } from "../src/desk";
import { expectedUsage } from "../src/usage";
import type { BuckyAnswer, DeskFrame } from "../src/wire";
import { Box, T0, call, device, fakeWorld, gateway, inbox, now, reset, rows, tick, watched } from "./harness";

const MINUTE = 60_000;
const DAY = 86_400_000;
const CLOCK = { now: T0, timezone: "Asia/Taipei" };
const UNTIL = "2093-12-10T18:00";
const ENDS = Date.UTC(2093, 11, 10, 10, 0);

const mailWait = (trigger: Record<string, unknown> = {}) => ({
  on: "event", connection: "google", event: "google.mail", from: "anyone", filter: { thread_id: "t1" }, once: true, until: UNTIL, ...trigger,
});

function parsed(trigger: Record<string, unknown>, extra: Record<string, unknown> = {}): Automation {
  const automation = parseAutomation("reply", { title: "Ana's reply", prompt: "Sum it up", trigger, ...extra }, CLOCK);
  if (typeof automation === "string") throw new Error(automation);
  return automation;
}

describe("a trigger that waits for one thing", () => {
  const refused = (trigger: Record<string, unknown>, extra: Record<string, unknown> = {}) => parseAutomation("reply", { title: "Ana's reply", prompt: "Sum it up", trigger, ...extra }, CLOCK);

  it("keeps the end of the wait as a wall clock, and goes on in its chat", () => {
    expect(parsed(mailWait())).toMatchObject({
      conversation: "continue",
      trigger: { on: "event", connection: "google", event: "google.mail", place: null, filter: { thread_id: "t1" }, from: "anyone", once: true, until: UNTIL, timezone: "Asia/Taipei" },
    });
    expect(parsed(mailWait({ until: "2093-12-10T10:00:00Z" })).trigger).toMatchObject({ until: UNTIL, timezone: "Asia/Taipei" });
    expect(parsed({ on: "schedule", cron: "*/30 * * * *", once: true, until: UNTIL }, { check: "async () => ({ found: '' })" }).trigger)
      .toEqual({ on: "schedule", cron: "*/30 * * * *", timezone: "Asia/Taipei", once: true, until: UNTIL });
    const standing = mailWait({ once: false });
    expect(parsed(standing)).toMatchObject({ conversation: "new", trigger: expect.not.objectContaining({ until: UNTIL }) });
  });

  it("says what is missing or cannot be", () => {
    expect(refused(mailWait({ until: undefined }))).toBe("Say with until how long it waits, a wall-clock time such as 2027-01-04T18:00. You go on then even if nothing came.");
    expect(refused(mailWait({ once: undefined }))).toBe("until goes with once: true, for a trigger that waits for one thing.");
    expect(refused(mailWait({ until: "2095-12-10T18:00" }))).toBe("It waits for up to a year.");
    expect(refused(mailWait({ from: undefined }))).toContain('from "anyone" for a reply from someone else');
    expect(refused(mailWait({ reply: "thread" }))).toContain("answers nothing at the source");
    expect(refused({ on: "schedule", cron: "*/30 * * * *", once: true, until: UNTIL })).toContain("needs a check");
    expect(refused(mailWait(), { enabled: false })).toBe("A one-time trigger cannot be paused. Remove it instead.");
    expect(refused(mailWait(), { alert: { when: "Ana replied" } })).toContain("Leave alert out.");
    expect(refused(mailWait(), { conversation: "linked" })).toBe("Only a recurring routine belongs to a chat.");
  });

  it("refuses to start a run for everything that comes", () => {
    const google = [{ id: "google", provider: "google", events: ["google.mail"] }, { id: "slack", provider: "slack", events: ["slack.message"] }];
    const problems = (trigger: Record<string, unknown>, extra = {}) => automationProblems(parsed(mailWait(trigger), extra), google, 0, T0);
    expect(problems({})).toEqual([]);
    expect(problems({ filter: {} })).toEqual([expect.stringContaining("Narrow it with filter")]);
    expect(problems({ filter: {}, place: "me@example.com" })).toHaveLength(1);
    expect(problems({ filter: {} }, { check: "async ({ event }) => ({ found: event.text })" })).toEqual([]);
    expect(problems({ filter: {}, connection: "slack", event: "slack.message", place: "C1" })).toEqual([]);
    expect(problems({ until: "2093-12-07T08:00" })).toEqual([expect.stringContaining("has already passed")]);
  });

  it("is due when the wait ends, and on its schedule until then", () => {
    const mail = parsed(mailWait());
    const end = ENDS + spread("brew-site", "reply");
    expect(nextDue("brew-site", mail, T0)).toBe(end);
    expect(nextDue("brew-site", mail, end)).toBeNull();
    const looks = parsed({ on: "schedule", cron: "0 9 * * *", once: true, until: UNTIL }, { check: "async () => ({ found: '' })" });
    const dues: number[] = [];
    for (let at = nextDue("brew-site", looks, T0 + MINUTE); at !== null; at = nextDue("brew-site", looks, at)) dues.push(at);
    expect(dues.map((at) => at - spread("brew-site", "reply"))).toEqual([T0 + DAY, T0 + 2 * DAY, T0 + 3 * DAY, ENDS]);

    const row = { bot: "brew-site", automation: looks, nextDue: dues[0]!, tab: null, lastRunAt: null };
    expect(dueNow([row], dues[0]!).run.map(isTimeUp)).toEqual([false]);
    expect(dueNow([row], end + DAY).run.map((run) => [isTimeUp(run), run.next])).toEqual([[true, null]]);
  });

  it("reads as what it waits for and until when", () => {
    expect(describeTrigger(parsed(mailWait()).trigger)).toBe("Until Dec 10, 2093, 18:00 · Anyone sends you mail in Gmail · One mail thread only");
    expect(sendsToInbox(parsed(mailWait()))).toBe(true);
    expect(sendsToInbox(parsed(mailWait({ once: false })))).toBe(false);
  });

  it("counts what its check uses only until the wait ends", () => {
    const check = "async () => ({ found: '' })";
    const usage = (until: string) => expectedUsage(parsed({ on: "schedule", cron: "*/5 * * * *", once: true, until }, { check }), undefined, T0);
    expect(usage(UNTIL)).toBeNull();
    expect(usage("2093-12-22T09:00")).toBe("Its check runs about 4,320 times until then and uses about 1.5 compute hours. Runs it starts add to that.");
    expect(usage("2094-06-10T18:00")).toBe("Its check runs about 8,760 times a month and uses about 2.9 compute hours. Runs it starts add to that.");
  });
});

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const MAIN = "main:brew-site";
const infoPath = "/v1/client/bots/brew-site/info";
type Turn = Extract<DeskFrame, { t: "turn" }>;
type Phone = Awaited<ReturnType<typeof device>>;

const info = async (): Promise<Settings> => (await call(infoPath, { session: "cs_phone" })).json();
const waitsLeft = async () => (await info()).items.filter((i) => i.kind === "automation").map((i) => i.key);

async function owner(change: unknown): Promise<Settings & { error?: string }> {
  const { rev: base } = await info();
  return (await call(infoPath, { session: "cs_phone", method: "POST", body: JSON.stringify({ request: crypto.randomUUID(), base, change }) })).json();
}

async function bucky(turn: Turn, tool: string, args: unknown = {}): Promise<BuckyAnswer> {
  return (await call("/v1/box/change", {
    method: "POST", origin: null, headers: { authorization: "Bearer bot-brew" }, body: JSON.stringify({ id: crypto.randomUUID(), turn: turn.turn, tool, args }),
  })).json();
}

const wait = (extra: Record<string, unknown> = {}, trigger: Record<string, unknown> = {}, key = "reply") => ({
  op: "put", ifVersion: null, item: { kind: "automation", key, body: { title: "Ana's reply", prompt: "Sum it up here", trigger: mailWait({ timezone: "UTC", ...trigger }), ...extra } },
});
const matched = (turn: Turn) => bucky(turn, "report_condition", { result: "matched" });
const silently = (turn: Turn) => bucky(turn, "finish_silently");

const mail = (id: string, extra: Partial<ConnectorEvent> = {}): ConnectorEvent => ({
  id, kind: "google.mail", bot: "brew-site" as BotId, connection: "google", actor: { id: "ana@example.com", name: "Ana", isOwner: false }, place: "me@example.com",
  source: `Gmail from Ana: ${id}`, text: `The body of ${id}`, fields: { thread_id: "t1", from: "ana@example.com" }, reply: null, at: now(), ...extra,
});
const arrive = async (...events: ConnectorEvent[]) => {
  const runs = (await desk(env).trigger(events)).map((r) => r.runs);
  await tick(0);
  return runs;
};

async function start(box: Box, turn = box.turns().at(-1)!): Promise<Turn> {
  await box.durable({ t: "accepted", turn: turn.turn });
  await box.durable({ t: "started", turn: turn.turn, session: turn.session.id, at: now() });
  return turn;
}
const finish = (box: Box, turn: Turn, reply: string, outcome: Record<string, unknown> = { kind: "done" }) =>
  box.durable({ t: "finished", turn: turn.turn, outcome, reply, usage: null, at: now() });

async function connect(id: string): Promise<void> {
  await runInDurableObject(desk(env), (_, state) => {
    state.storage.sql.exec("INSERT INTO connections (bot, id, provider, label, can_ask, at) VALUES ('brew-site', ?1, ?1, ?1, '[]', 0)", id);
  });
}

/** The owner asked for something that waits for someone else, and the bot saved what it waits for. */
async function waiting(change: unknown = wait()) {
  const box = await Box.connect("bot-brew", { caps: ["config", "info", "check"] });
  const phone = await device();
  await phone.send({ t: "hello", since: null, timezone: "UTC" });
  await connect("google");
  await connect("slack");
  await phone.send({ t: "send", bot: "brew-site", clientId: "ask", text: "Ask Ana when she can come." });
  const asking = await start(box);
  const answer = await bucky(asking, "change_setting", { change });
  await watched(phone, () => finish(box, asking, "I asked her."));
  const { rev, synced } = await info();
  if (!synced) await box.send({ t: "synced", rev, ok: true, detail: null });
  return { box, phone, asking, answer };
}

/** The waits that the phone was last told a tab has. */
const shown = (phone: Phone, tab = MAIN): TabWait[] | undefined =>
  (phone.events().filter((f) => f.kind === "tab" && f.tab.id === tab).at(-1)?.tab as TabView | undefined)?.waits;
const lines = async () => (await rows("SELECT role, text FROM chat_messages WHERE tab = ? ORDER BY id", MAIN)).map((m) => [m.role, m.text]);
const BEFORE = [["owner", "Ask Ana when she can come."], ["bot", "I asked her."]];

describe("a chat that waits", () => {
  it("goes on by itself once what it waits for comes, and stops waiting", async () => {
    const { box, phone, asking, answer } = await waiting();
    expect(answer).toEqual({ ok: true, text: expect.stringMatching(/^Done: Added rule "Ana's reply" \(change \d+\)\. It waits until 2093-12-10T18:00, UTC\. What comes starts a run in this chat, and so does the end of the wait\. Tell the owner what you wait for and until when, then end your turn\.$/) });
    expect(shown(phone)).toEqual([{ id: "reply", title: "Ana's reply", on: "event", until: ENDS + 8 * 60 * MINUTE }]);

    expect(await arrive(mail("other", { fields: { thread_id: "t2" } }))).toEqual([0]);
    expect(await arrive(mail("Friday works"))).toEqual([1]);
    const run = await start(box);
    expect(run).toMatchObject({ turn: "e:brew-site:reply:Friday works", session: { id: asking.session.id }, info: [{ source: "Gmail from Ana: Friday works", author: "Ana" }] });
    expect(run.text).toMatch(/^This is a run of your one-time trigger "Ana's reply", set off by Ana in Gmail from Ana: Friday works\. What happened is attached as information\. You made it in this chat to wait for one thing, until Dec 10, 2093, 18:00\./);
    expect(run.text).toMatch(/\n\nSum it up here$/);

    expect(await matched(run)).toEqual({ ok: true, text: "The wait is over. Go on with what you waited for." });
    expect(await waitsLeft()).toEqual([]);
    expect(shown(phone)).toBeUndefined();
    expect(await silently(run)).toEqual({ ok: false, text: "The wait is over, so tell the owner what came of it." });
    await finish(box, run, "Ana can come on Friday.");
    await tick(MINUTE);
    expect(await lines()).toEqual([...BEFORE, ["note", "Ana's reply · Gmail from Ana: Friday works"], ["bot", "Ana can come on Friday."]]);
    expect((await inbox()).items).toMatchObject([{ kind: "finished", tab: MAIN, summary: "Ana can come on Friday." }]);
    expect((await info()).history[0]).toMatchObject({ automationTitle: "Ana's reply", ran: true });

    expect(await arrive(mail("And another"))).toEqual([0]);
    await tick(5 * DAY);
    expect(box.turns()).toHaveLength(2);
    expect(await rows("SELECT COUNT(*) AS n FROM tabs")).toEqual([{ n: 1 }]);
  });

  it("keeps waiting after what was not it, and leaves one line of that", async () => {
    const { box, phone } = await waiting();
    for (const id of ["We got your mail", "Out of office"]) {
      expect(await arrive(mail(id))).toEqual([1]);
      const run = await start(box);
      expect((await silently(run)).ok).toBe(true);
      await finish(box, run, "Only an automatic reply.");
      expect(await lines()).toEqual([...BEFORE, ["note", `Ana's reply · Gmail from Ana: ${id} · not it, still waiting`]]);
    }
    expect(phone.events().filter((f) => f.kind === "unsent").map((f) => f.message.text)).toEqual(["Ana's reply · Gmail from Ana: We got your mail · not it, still waiting"]);
    expect(await waitsLeft()).toEqual(["reply"]);
    expect(shown(phone)).toHaveLength(1);
    await tick(MINUTE);
    expect((await inbox()).items).toEqual([]);

    await arrive(mail("Friday works"));
    const run = await start(box);
    await matched(run);
    await finish(box, run, "Ana can come on Friday.");
    expect((await lines()).slice(2)).toEqual([["note", "Ana's reply · Gmail from Ana: Friday works"], ["bot", "Ana can come on Friday."]]);
  });

  it("waits on when a run forgets to say that it was it", async () => {
    const { box, phone } = await waiting();
    await arrive(mail("Friday works"));
    await finish(box, await start(box), "Ana can come on Friday.");
    expect(await waitsLeft()).toEqual(["reply"]);
    expect(shown(phone)).toHaveLength(1);
  });

  it("goes on when the wait ends, and is gone then", async () => {
    const { box, phone, asking } = await waiting();
    await tick(ENDS + 8 * 60 * MINUTE + 2_000 - T0);
    const run = await start(box);
    expect(run).toMatchObject({ turn: expect.stringMatching(/^r:brew-site:reply:\d+$/), session: { id: asking.session.id } });
    expect(run.text).toMatch(/^Time is up for your one-time trigger "Ana's reply" \(Dec 10, 2093, 18:00\)\. What it waited for was not seen, and it is removed now\. A notice can get lost, so look once more yourself/);
    expect(await waitsLeft()).toEqual([]);
    expect(shown(phone)).toBeUndefined();
    await finish(box, run, "Ana has not answered. Shall I ask again?");
    await tick(MINUTE);
    expect((await lines()).slice(2)).toEqual([["note", "Ana's reply · time is up"], ["bot", "Ana has not answered. Shall I ask again?"]]);
    expect((await inbox()).items).toMatchObject([{ kind: "finished", summary: "Ana has not answered. Shall I ask again?" }]);
  });

  it("says nothing at the end of a wait that the chat settled meanwhile", async () => {
    const { box } = await waiting();
    await tick(ENDS + 8 * 60 * MINUTE + 2_000 - T0);
    const run = await start(box);
    expect((await silently(run)).ok).toBe(true);
    await finish(box, run, "Settled already.");
    await tick(MINUTE);
    expect(await lines()).toEqual(BEFORE);
    expect((await inbox()).items).toEqual([]);
  });

  it("drops whatever else came once one of them was it", async () => {
    const { box, phone } = await waiting();
    expect(await arrive(mail("Friday works"), mail("Or Saturday"), mail("Any day"))).toEqual([1, 1, 1]);
    const run = await start(box);
    expect(run.turn).toBe("e:brew-site:reply:Friday works");
    await matched(run);
    await finish(box, run, "Ana can come on Friday.");
    await tick(MINUTE);
    expect(box.turns()).toHaveLength(2);
    expect((await lines()).slice(2)).toEqual([["note", "Ana's reply · Gmail from Ana: Friday works"], ["bot", "Ana can come on Friday."]]);
    expect(await rows("SELECT id FROM turns WHERE state != 'finished'")).toEqual([]);
    expect((phone.events().filter((f) => f.kind === "tab").at(-1)!.tab as TabView).queued).toBe(false);
  });

  it("is stopped by the owner at any time, and goes on in the same chat when they take that back", async () => {
    const { box, phone } = await waiting();
    await arrive(mail("Friday works"), mail("Or Saturday"));
    const first = await start(box);
    const { history } = await owner({ op: "remove", kind: "automation", key: "reply" });
    expect(shown(phone)).toBeUndefined();
    expect((await silently(first)).ok).toBe(true);
    await finish(box, first, "Not it.");
    await tick(MINUTE);
    expect(box.turns()).toHaveLength(2);
    expect(await lines()).toEqual(BEFORE);

    await owner({ op: "undo", id: history[0]!.id });
    expect(shown(phone)).toHaveLength(1);
    expect(await arrive(mail("Friday it is"))).toEqual([1]);
    expect(await rows("SELECT COUNT(*) AS n FROM tabs")).toEqual([{ n: 1 }]);
  });

  it("keeps a wait that the run set anew before it said that the first was over", async () => {
    const { box } = await waiting();
    await arrive(mail("Friday works"));
    const run = await start(box);
    const version = JSON.parse((await bucky(run, "list_settings", { kind: "automation", key: "reply" })).text)[0].version;
    const change = { op: "put", ifVersion: version, item: { kind: "automation", key: "reply", body: { trigger: { until: "2093-12-20T18:00" } } } };
    expect((await bucky(run, "change_setting", { change })).ok).toBe(true);
    expect((await matched(run)).text).toContain("You changed the trigger since this run began");
    await finish(box, run, "I asked Ana which hour.");
    expect(await waitsLeft()).toEqual(["reply"]);
    expect(await arrive(mail("At ten"))).toEqual([1]);
  });

  it("waits for several things at once, and only refuses the same one twice", async () => {
    const { box, phone, asking } = await waiting();
    await phone.send({ t: "send", bot: "brew-site", clientId: "more", text: "Ask Bea too." });
    const turn = await start(box);
    expect(turn.session.id).toBe(asking.session.id);
    const other = (id: string, thread: string, until = "2093-12-08T18:00") => bucky(turn, "change_setting", { change: wait({ title: "Bea's reply" }, { filter: { thread_id: thread }, until }, id) });
    expect((await other("again", "t1")).text).toContain("Similar automation settings exist: reply.");
    expect((await other("bea", "t9")).ok).toBe(true);
    expect(shown(phone)!.map((w) => w.id)).toEqual(["bea", "reply"]);
  });

  it("posts what a check found with no model when that is all it is for, and says so when nothing came", async () => {
    const check = "#!/bin/sh\ngrep tracking \"$EVENT_FILE\"";
    const { box, phone } = await waiting(wait({ prompt: "", check }, { filter: {} }));
    const asked = () => box.received.filter((f) => f.t === "check");
    await arrive(mail("Nothing here"));
    await box.send({ t: "checked", id: asked()[0]!.id, output: "", state: "" });
    expect(await waitsLeft()).toEqual(["reply"]);
    await arrive(mail("Your tracking number"));
    await box.send({ t: "checked", id: asked()[1]!.id, output: "Tracking number 1Z999", state: "" });
    expect(box.turns()).toHaveLength(1);
    expect(await waitsLeft()).toEqual([]);
    expect(shown(phone)).toBeUndefined();
    expect((await lines()).at(-1)).toEqual(["bot", "Tracking number 1Z999"]);

    await phone.send({ t: "send", bot: "brew-site", clientId: "next", text: "And the next parcel." });
    const turn = await start(box);
    expect((await bucky(turn, "change_setting", { change: wait({ prompt: "", check }, { filter: {} }) })).ok).toBe(true);
    await finish(box, turn, "I will.");
    await tick(ENDS + 8 * 60 * MINUTE + 2_000 - T0);
    expect(box.turns()).toHaveLength(2);
    expect((await lines()).at(-1)).toEqual(["bot", "Nothing came by Dec 10, 2093, 18:00, so I stopped waiting."]);
    expect(await waitsLeft()).toEqual([]);
  });

  it("looks on a schedule with its check, and only what that finds starts a run", async () => {
    const check = "#!/bin/sh\ncurl -s https://example.com/status";
    const { box } = await waiting(wait({ check }, { on: "schedule", cron: "*/30 * * * *", connection: undefined, event: undefined, from: undefined, filter: undefined }));
    const asked = () => box.received.filter((f) => f.t === "check");
    await tick(30 * MINUTE + 2_000);
    await box.send({ t: "checked", id: asked()[0]!.id, output: "", state: "open" });
    await tick(30 * MINUTE);
    expect(box.turns()).toHaveLength(1);
    await box.send({ t: "checked", id: asked()[1]!.id, output: "Approved", state: "approved" });
    const run = await start(box);
    expect(run.text).toMatch(/^Your one-time trigger "Ana's reply" saw something\. Its check found something, which is attached as information\. You made it in this chat to wait for one thing/);
    await matched(run);
    await finish(box, run, "It was approved.");
    await tick(DAY);
    expect(asked()).toHaveLength(2);
    expect(box.turns()).toHaveLength(2);
  });

  it("answers nothing in the Slack thread that set it off, and leaves a mention of the bot its own answer", async () => {
    const { box } = await waiting(wait({}, { connection: "slack", event: "slack.mention", place: "C1", filter: {} }));
    const reply = { connection: "slack", ref: JSON.stringify({ channel: "C1", thread: "1.2" }) };
    const mention = mail("Ev1", { kind: "slack.mention", connection: "slack", place: "C1", source: "Slack #garden", reply, actor: { id: "U1", name: "Justin", isOwner: true } });
    expect(await arrive(mention)).toEqual([2]);
    const run = box.turns().find((t) => t.turn === "e:brew-site:reply:Ev1")!;
    await start(box, run);
    await matched(run);
    await finish(box, run, "Between us: Ana agreed.");
    await tick(2_000);
    expect((await gateway().replies()).map((r) => r.text)).not.toContain("Between us: Ana agreed.");
    expect(box.turns().map((t) => t.turn)).toContain("e:brew-site:ask:Ev1");
  });

  it("goes on after the owner connects what a run asked for, and can still end the wait", async () => {
    const { box } = await waiting();
    await arrive(mail("Friday works"));
    const run = await start(box);
    const definition = { host: "api.garden.example", auth: "bearer" };
    expect((await bucky(run, "request_connector", { id: "garden", provider: "api", reason: "Read the calendar.", definition })).ok).toBe(true);
    await finish(box, run, "I need the calendar.");
    const connect = { op: "connect", provider: "api", definition, operations: ["request"], secret: "garden-key-1" };
    expect((await call("/v1/client/bots/brew-site/connectors/garden", { session: "cs_phone", method: "POST", body: JSON.stringify(connect) })).ok).toBe(true);
    const next = await start(box);
    expect(next.turn).toMatch(/^connected:/);
    expect((await matched(next)).text).toBe("The wait is over. Go on with what you waited for.");
    expect(await waitsLeft()).toEqual([]);
  });

  it("goes on in a chat of its own once the owner deleted the one it was made in", async () => {
    const { box, phone } = await waiting({ op: "remove", kind: "automation", key: "none", ifVersion: 1 });
    await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: "side" });
    await phone.send({ t: "send", bot: "brew-site", tab: "side", clientId: "side", text: "Ask Ana again." });
    const asking = await start(box);
    expect((await bucky(asking, "change_setting", { change: wait() })).ok).toBe(true);
    await finish(box, asking, "I asked her.");
    expect(shown(phone, "side")).toHaveLength(1);
    await phone.send({ t: "tab", op: "delete", bot: "brew-site", tab: "side" });
    await arrive(mail("Friday works"), mail("Or Saturday"));
    const run = await start(box, box.turns()[2]!);
    await finish(box, run, "Ana can come on Friday.");
    const tabs = await rows("SELECT id FROM tabs WHERE automation = 'reply'");
    expect(tabs).toHaveLength(1);
    expect(shown(phone, String(tabs[0]!.id))).toHaveLength(1);
  });

  it("reads no other chat in a run that someone else set off", async () => {
    const { box } = await waiting();
    await arrive(mail("Friday works"));
    expect((await bucky(await start(box), "search_context", { kind: "conversation", query: "Ana" })).ok).toBe(false);
  });

  it("stays a chat that the bot's others can find", async () => {
    const { box, phone } = await waiting();
    await arrive(mail("Friday works"));
    const run = await start(box);
    await matched(run);
    await finish(box, run, "Ana can come on Friday.");
    await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: "side" });
    await phone.send({ t: "send", bot: "brew-site", tab: "side", clientId: "side", text: "When can she come?" });
    const turn = await start(box);
    expect((await bucky(turn, "search_context", { kind: "conversation", query: "Ana" })).text).toContain("Ask Ana when she can come.");
  });
});

describe("a one-time routine in a chat", () => {
  it("leaves nothing there when it has nothing to tell", async () => {
    const { box } = await waiting(wait({ title: "Look again" }, { on: "once", inMinutes: 10 }));
    await tick(10 * MINUTE + 2_000);
    const run = await start(box);
    expect((await silently(run)).ok).toBe(true);
    await finish(box, run, "All quiet.");
    expect(await lines()).toEqual([...BEFORE, ["note", "Look again · scheduled run"]]);
  });

  it("shows in the chat until its time comes", async () => {
    const { box, phone } = await waiting(wait({ title: "Look again" }, { on: "once", inMinutes: 10 }));
    expect(shown(phone)).toEqual([{ id: "reply", title: "Look again", on: "once", until: T0 + 10 * MINUTE }]);
    await tick(10 * MINUTE + 2_000);
    await start(box);
    expect(shown(phone)).toBeUndefined();
  });
});
