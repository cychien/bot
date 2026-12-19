import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { legacyIdentity } from "../../gateway/src/identity";
import type { CardView } from "../src/clientwire";
import { desk } from "../src/desk";
import type { Settings } from "../src/config";
import type { BuckyAnswer, BuckyCall } from "../src/wire";
import { Box, T0, call, device, fakeWorld, now, reset, rows, tick } from "./harness";

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const MINUTE = 60_000;
const DUE = T0 + 5 * MINUTE + 1123;

const infoPath = (scope: string) => `/v1/client/bots/${encodeURIComponent(scope)}/info`;

async function info(scope: string): Promise<Settings> {
  return (await call(infoPath(scope), { session: "cs_phone" })).json();
}

async function owner(body: unknown, base?: number): Promise<Settings & { error?: string }> {
  const res = await call(infoPath("brew-site"), { session: "cs_phone", method: "POST", body: JSON.stringify({ request: crypto.randomUUID(), base, change: body }) });
  return res.json();
}

async function bucky(call_: Omit<BuckyCall, "turn"> & { turn?: string | null }, token = "bot-brew"): Promise<BuckyAnswer> {
  const res = await call("/v1/box/change", { method: "POST", origin: null, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ turn: "c:c1", ...call_ }) });
  return res.json();
}

const morning = (extra: Record<string, unknown> = {}) => ({
  op: "put",
  item: { kind: "automation", key: "morning", body: { title: "Morning brief", prompt: "Summarize the inbox", trigger: { on: "schedule", cron: "5 1 * * *", timezone: "UTC" }, ...extra } },
});

async function cards(): Promise<{ card: CardView; tab: string }[]> {
  return (await rows("SELECT card, tab FROM chat_messages WHERE card_id LIKE 'v:%' ORDER BY id")).map((r) => ({ card: JSON.parse(String(r.card)), tab: String(r.tab) }));
}

/** A bot mid-turn: the owner asked in the main tab, and the box is running it. */
async function asked(text: string) {
  const box = await Box.connect("bot-brew", { caps: ["config"] });
  const phone = await device();
  await phone.send({ t: "send", bot: "brew-site", clientId: "c1", text });
  expect(box.turns().map((t) => t.turn)).toEqual(["c:c1"]);
  await box.durable({ t: "accepted", turn: "c:c1" });
  await box.durable({ t: "started", turn: "c:c1", session: box.turns()[0]!.session.id, at: now() });
  const tab = String((await rows("SELECT sessions.tab FROM turns JOIN sessions ON sessions.id = turns.session WHERE turns.id = 'c:c1'"))[0]!.tab);
  return { box, phone, tab };
}

describe("the bot's own settings", () => {
  it("syncs only this bot's live memories through tool calls, owner edits, deletion and Undo", async () => {
    const { box } = await asked("Remember that I prefer short reports.");
    await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app" });
    const key = "reports";
    const put = (text: string) => ({ op: "put", item: { kind: "memory", key, body: { title: "Report format", text } } });
    const list = async (token = "bot-brew") => {
      const answer = await bucky({ id: "read", tool: "list_settings", args: { kind: "memory" } }, token);
      expect(answer.ok).toBe(true);
      return JSON.parse(answer.text);
    };
    const instructions = async () => {
      const res = await call("/v1/box/config", { headers: { authorization: "Bearer bot-brew" }, origin: null });
      return (await res.json<{ instructions: string }>()).instructions;
    };
    const save = { id: "remember", tool: "change_setting" as const, args: { change: put("Keep reports short.") } };
    const answer = await bucky(save);
    expect(answer.ok).toBe(true);
    expect(await bucky(save)).toEqual(answer);
    expect(await list()).toEqual([save.args.change.item]);
    expect(await list("bot-seo")).toEqual([]);
    const saved = await info("brew-site");
    expect(saved.items).toContainEqual(save.args.change.item);
    expect(saved.history).toMatchObject([{ kind: "memory", key, added: true, author: "bot" }]);
    expect(await cards()).toMatchObject([{ card: { data: { title: 'Added memory "Report format"', detail: "Keep reports short." } } }]);
    expect(await instructions()).toContain("Keep reports short.");
    await tick(0);
    expect(box.received).toContainEqual({ t: "sync", rev: saved.rev });

    const edit = put("Start with the totals.\nUse euros.");
    const edited = await owner(edit, saved.rev);
    expect(await list()).toEqual([edit.item]);
    expect(await instructions()).toContain("Start with the totals.\\nUse euros.");
    expect(await instructions()).not.toContain("Keep reports short.");
    expect((await cards())[0]?.card.state).toBe("closed");
    const deleted = await owner({ op: "remove", kind: "memory", key }, edited.rev);
    expect(deleted.items.some((i) => i.kind === "memory")).toBe(false);
    expect(await list()).toEqual([]);
    expect(await instructions()).not.toContain("Saved memories");
    expect(deleted.history[0]).toMatchObject({ kind: "memory", key, memoryTitle: "Report format", removed: true, author: "user" });
    await owner({ op: "undo", id: deleted.history[0]!.id }, deleted.rev);
    expect(await list()).toEqual([edit.item]);
    expect(await instructions()).toContain("Use euros.");
    const remove = { op: "remove", kind: "memory", key };
    expect((await bucky({ id: "forget", tool: "change_setting", args: { change: remove } })).ok).toBe(true);
    expect(await list()).toEqual([]);
    expect(await instructions()).not.toContain("Use euros.");
  });

  it("discovers only its own connectors and their events from a running chat", async () => {
    await asked("What can you use?");
    await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app" });
    await desk(env).connectionChanged("brew-site", { id: "slack", provider: "slack", label: "Slack Work" }, "slack");
    const reply = await bucky({ id: "ls", tool: "list_settings", args: { kind: "connector" } });
    expect(reply.ok).toBe(true);
    expect(JSON.parse(reply.text)).toMatchObject([{ key: "slack", body: { enabled: true, events: ["slack.mention", "slack.message"] } }]);
    expect(await bucky({ id: "other", tool: "list_settings", args: { kind: "connector" } }, "bot-seo")).toEqual({ ok: true, text: "[]" });
  });

  it("keeps a warm session ready when only a schedule changes", async () => {
    const { box } = await asked("every morning");
    await bucky({ id: "1", tool: "change_setting", args: { change: morning() } });
    await tick(0);
    expect(box.received.filter((f) => f.t === "sync")).toEqual([]);
    expect((await info("brew-site")).synced).toBe(true);
  });

  it("requests a grant, then uses it in the same turn without seeing the credential", async () => {
    const { box } = await asked("Check my Meta Ads campaigns.");
    const args = { provider: "meta", id: "ads", operations: ["campaigns"], reason: "List active campaigns." };
    const request = () => bucky({ id: "new", tool: "request_connector", args });
    const use = () => bucky({ id: "read", tool: "call_connector", args: { id: "ads", operation: "campaigns", input: { account: "42" }, bot: "seo" } });
    const edit = (body: unknown, session: string | undefined = "cs_phone") => call("/v1/client/bots/brew-site/connectors/ads", { session, method: "POST", body: JSON.stringify(body) });
    expect((await request()).ok).toBe(true);
    expect((await request()).ok).toBe(true);
    expect((await info("brew-site")).connections).toMatchObject([{ id: "ads", pending: true, enabled: false }]);
    expect((await use()).ok).toBe(false);
    const grant = { op: "connect", provider: "meta", operations: ["campaigns"], secret: "private-access-token" };
    expect((await edit(grant, "bot-brew")).status).toBe(401);
    expect((await edit({ ...grant, operations: ["accounts"] })).status).toBe(400);
    const granted = await edit(grant);
    expect(granted.status).toBe(200);
    expect(await granted.text()).not.toContain(grant.secret);
    expect(JSON.parse((await use()).text)).toEqual({ account: "owner", bot: "brew-site", id: "ads", operation: "campaigns", input: { account: "42" } });
    expect((await edit({ op: "toggle", enabled: false })).ok).toBe(true);
    expect((await use()).ok).toBe(false);
    expect((await edit({ op: "toggle", enabled: true })).ok).toBe(true);
    expect((await use()).ok).toBe(true);
    expect((await edit({ op: "remove" })).ok).toBe(true);
    expect((await use()).ok).toBe(false);
    expect(box.received.filter((f) => f.t === "sync")).toEqual([]);
    expect(JSON.stringify(await rows("SELECT * FROM chat_messages"))).not.toContain(grant.secret);
  });

  it("only runs catalog abilities installed by the owner", async () => {
    await asked("Set up morning reports");
    const change = (key: string, body: object) => ({ op: "put", item: { kind: "ability", key, body } });
    const submit = (id: string, input: object) => bucky({ id, tool: "change_setting", args: { change: input } });
    for (const key of ["briefs", "coding"]) {
      const inline = change(key, { package: { name: "Briefs", summary: "Reports", items: [morning().item] } });
      expect((await submit(key, inline)).ok).toBe(false);
      expect((await owner(inline, (await info("brew-site")).rev)).error).toContain("catalog");
    }
    expect((await info("brew-site")).runs).toEqual([]);
    const install = change("coding", {});
    expect((await submit("install", install)).ok).toBe(false);
    const installed = await owner(install, (await info("brew-site")).rev);
    const discover = async () => JSON.parse((await bucky({ id: "read", tool: "list_settings", args: { kind: "ability", key: "coding" } })).text);
    expect(await discover()).toMatchObject([{ cards: { "change-ready": { data: { repo: { type: "text" } } } } }]);
    const log = () => bucky({ id: "event", tool: "log_activity", args: { ability: "coding", text: "Reviewed changes" } });
    expect((await log()).ok).toBe(true);
    await log();
    expect((await info("brew-site")).activity).toMatchObject([{ text: "Reviewed changes" }]);
    const pause = change("coding", { enabled: false });
    expect((await submit("pause", pause)).ok).toBe(false);
    const off = await owner(pause, installed.rev);
    expect((await discover())[0]).not.toHaveProperty("cards");
    expect(off.history[0]!.toggle).toEqual({ enabled: false, name: "Coding" });
    expect(off.abilities?.find((a) => a.id === "coding")).toMatchObject({ actions: [], skills: [], uses: [], setup: null });
    expect(await (await call("/v1/client/bots/brew-site/composer", { session: "cs_phone" })).json()).toEqual({ active: [], actions: [], skills: [] });
    expect(await desk(env).bundleFor(legacyIdentity("brew-site"))).toMatchObject({ abilities: [], instructions: "" });
    expect((await log()).ok).toBe(false);
    expect((await submit("resume", install)).ok).toBe(false);
    await owner({ op: "undo", id: off.history[0]!.id });
    expect((await desk(env).bundleFor(legacyIdentity("brew-site")))?.abilities).toMatchObject([{ id: "coding" }]);
  });

  it("sets up a routine the owner asked for in chat, shows it as a card in that tab, and runs it", async () => {
    const { box, phone, tab } = await asked("every morning at 01:05 UTC, summarize my inbox");
    const answer = await bucky({ id: "1", tool: "change_setting", args: { change: morning() } });
    const id = (await info("brew-site")).history[0]!.id;
    expect(answer).toEqual({ ok: true, text: `Done: Added routine "Morning brief" (change ${id}). The owner sees it in this chat with an Undo. It runs next at 2093-12-07T01:05:01.123Z.` });
    expect(await cards()).toEqual([
      {
        tab,
        card: { id: `v:${id}`, ability: "bucky", card: "change", data: { title: 'Added routine "Morning brief"', detail: "Every day at 01:05, UTC\nSummarize the inbox", version: id, pending: false }, state: "open", outcome: null },
      },
    ]);
    expect((await info("brew-site")).history.map((v) => [v.kind, v.key, v.author, v.rule, v.added])).toEqual([["automation", "morning", "bot", undefined, true]]);

    expect(await bucky({ id: "1", tool: "change_setting", args: { change: morning() } })).toEqual(answer);
    expect((await info("brew-site")).history).toHaveLength(1);
    expect(await cards()).toHaveLength(1);

    expect((await info("brew-site")).synced).toBe(true);
    await tick(DUE - T0);
    expect(box.turns().map((t) => t.turn)).toEqual(["c:c1", `r:brew-site:morning:${DUE}`]);
    const opened = phone.frames.filter((f) => f.t === "event" && f.kind === "tab").map((f) => (f as { tab: { automation?: string; openedBy?: string } }).tab);
    expect(opened.filter((t) => t.automation).map((t) => [t.automation, t.openedBy])).toContainEqual(["morning", "routine"]);
  });

  it("refuses what the rules do not allow, with the reason, and changes nothing", async () => {
    await asked("set things up");
    const bad = (extra: Record<string, unknown>) => bucky({ id: crypto.randomUUID(), tool: "change_setting", args: { change: morning(extra) } });
    expect(await bad({ trigger: { on: "schedule", cron: "0 25 * * *", timezone: "UTC" } })).toEqual({ ok: false, text: '"25" is not a valid hour.' });
    expect(await bad({ trigger: { on: "schedule", cron: "0 9 * * *", timezone: "Taipei" } })).toEqual({ ok: false, text: "Taipei is not a timezone. Use one such as Asia/Taipei or Europe/London." });
    expect(await bad({ trigger: { on: "event", event: "mention", connection: "slack" } })).toEqual({ ok: false, text: "This bot has no Slack connector. Add one in its settings first." });
    expect(await bucky({ id: "2", tool: "change_setting", args: {} })).toEqual({ ok: false, text: "Choose a setting to change." });
    expect(await bucky({ id: "3", turn: null, tool: "change_setting", args: { change: morning() } })).toEqual({ ok: false, text: "Settings can be changed only while a turn of this bot runs." });
    expect(await bucky({ id: "4", turn: "c:other", tool: "change_setting", args: { change: morning() } })).toEqual({ ok: false, text: "Settings can be changed only while a turn of this bot runs." });
    const stranger = await call("/v1/box/change", { method: "POST", origin: null, headers: { authorization: "Bearer nope" }, body: "{}" });
    expect(stranger.status).toBe(401);
    expect((await info("brew-site")).history).toEqual([]);
    expect(await cards()).toEqual([]);
  });

  it("puts back the previous version when the owner taps Undo, and closes the card", async () => {
    await asked("be more cheerful from now on");
    await owner({ op: "put", item: { kind: "profile", key: "", body: { name: "brew-site", job: "Calm and brief." } } }, (await info("brew-site")).rev);
    await bucky({ id: "1", tool: "change_setting", args: { change: { op: "put", item: { kind: "profile", key: "", body: { name: "brew-site", job: "Cheerful, with an emoji now and then." } } } } });
    const [{ card }] = await cards();
    expect(card).toMatchObject({ ability: "bucky", card: "change", data: { title: "Changed role", detail: "Cheerful, with an emoji now and then.", pending: false }, state: "open" });
    const version = Number(card!.data.version);

    const undone = await owner({ op: "undo", id: version });
    expect(undone.error).toBeUndefined();
    expect(undone.items.find((i) => i.kind === "profile")!.body).toEqual({ name: "brew-site", job: "Calm and brief." });
    expect((await cards())[0]!.card).toMatchObject({ state: "closed", outcome: "Undone" });
    const again = await owner({ op: "undo", id: version });
    expect(again.history.map((v) => v.id)).toEqual(undone.history.map((v) => v.id));
  });

  it("closes a card once the setting changed again, since its Undo no longer applies", async () => {
    await asked("add a morning brief");
    await bucky({ id: "1", tool: "change_setting", args: { change: morning() } });
    await owner(morning({ title: "Inbox" }), (await info("brew-site")).rev);
    expect((await cards())[0]!.card).toMatchObject({ state: "closed", outcome: "Changed again since" });

    const undo = await bucky({ id: "2", tool: "undo_change", args: { change: (await info("brew-site")).history[0]!.id } });
    expect(undo.text).toMatch(/^Done: Undid a change to routine "Morning brief" \(change \d+\)\. The owner sees it in this chat with an Undo\. It runs next at 2093-12-07T01:05:01\.123Z\.$/);
    expect((await info("brew-site")).items.find((i) => i.kind === "automation")!.body).toMatchObject({ title: "Morning brief" });
    await owner({ op: "remove", kind: "automation", key: "morning" }, (await info("brew-site")).rev);
    await owner(morning(), (await info("brew-site")).rev);
    expect((await info("brew-site")).history.map((v) => [v.undoes === null ? "" : "undo", v.removed, v.added ?? false])).toEqual([
      ["", false, true],
      ["", true, false],
      ["undo", false, false],
      ["", false, false],
      ["", false, true],
    ]);
  });

  it("lists the bot's settings in the shape a change takes", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    await owner({ op: "put", item: { kind: "skill", key: "brief", body: { description: "How to write a brief", files: [{ path: "SKILL.md", text: "---\ndescription: How to write a brief\n---\nShort." }] } } }, (await info("brew-site")).rev);
    await owner(morning(), (await info("brew-site")).rev);
    const list = async (args: unknown) => bucky({ id: crypto.randomUUID(), turn: null, tool: "list_settings", args });
    const all = await list({});
    expect(all.ok).toBe(true);
    expect(JSON.parse(all.text)).toEqual([
      { kind: "profile", key: "", body: { name: "brew-site", job: "" } },
      { kind: "automation", key: "morning", body: { title: "Morning brief", prompt: "Summarize the inbox", trigger: { on: "schedule", cron: "5 1 * * *", timezone: "UTC" }, conversation: "new", harness: null, model: null, effort: null, enabled: true }, nextRun: "2093-12-07T01:05:01.123Z" },
      { kind: "skill", key: "brief", body: { description: "How to write a brief", files: [{ path: "SKILL.md" }] } },
    ]);
    expect(JSON.parse((await list({ kind: "skill", key: "brief" })).text)[0].body.files[0].text).toBe("---\ndescription: How to write a brief\n---\nShort.");
    expect(await list({ kind: "rule" })).toEqual({ ok: false, text: 'There is no kind "rule". Use one of: profile, skill, memory, automation, ability, connector.' });
    expect(await list({ kind: "skill", key: "nope" })).toEqual({ ok: false, text: "There is no skill named nope." });
  });
});

describe("a rule the bot makes that others set off", () => {
  const triage = (trigger: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
    op: "put",
    item: {
      kind: "automation",
      key: "triage",
      body: { title: "Triage", prompt: "Sort the report into bug or question.", trigger: { on: "event", event: "slack.message", connection: "slack", place: "C1", from: "anyone", ...trigger }, ...extra },
    },
  });

  async function connectSlack(): Promise<void> {
    await runInDurableObject(desk(env), (_, state) => {
      state.storage.sql.exec("INSERT INTO connections (bot, id, provider, label, at) VALUES ('brew-site', 'slack', 'slack', 'Garden Co', 0)");
    });
  }

  const decide = async (id: number, allow: boolean) => {
    const res = await call(`/v1/client/bots/brew-site/changes/${id}`, { session: "cs_phone", method: "POST", body: JSON.stringify({ allow }) });
    return { status: res.status, body: await res.json() };
  };

  const pending = async () => (await rows("SELECT id FROM config_versions WHERE state = 'pending'")).map((r) => Number(r.id));

  it("rejects a trigger in an inline package before asking for approval", async () => {
    await asked("make triage");
    await connectSlack();
    const change = { op: "put", item: { kind: "ability", key: "bugs", body: { package: { name: "Bugs", summary: "Triage", items: [{ ...triage().item, key: "bugs-triage" }] } } } };
    expect((await bucky({ id: "p", tool: "change_setting", args: { change } })).ok).toBe(false);
    expect(await pending()).toEqual([]);
    expect((await info("brew-site")).runs).toEqual([]);
  });

  it("waits for the owner's Allow, then runs on the next event", async () => {
    const { tab } = await asked("triage what people post in #bugs");
    await connectSlack();
    const answer = await bucky({ id: "1", tool: "change_setting", args: { change: triage() } });
    const [id] = await pending();
    expect(answer).toEqual({
      ok: true,
      text: `Waiting for the owner: Added rule "Triage" (change ${id}). It lets people other than the owner set you off, so it applies only once the owner taps Allow on its card in this chat. Tell the owner it is waiting.`,
    });
    expect(await cards()).toEqual([
      {
        tab,
        card: {
          id: `v:${id}`,
          ability: "bucky",
          card: "change",
          data: {
            title: 'Added rule "Triage"',
            detail: "Anyone posts in Slack, in C1\nSort the report into bug or question.\n\nWaiting for you: it lets people other than you set this bot off.",
            version: id,
            pending: true,
          },
          state: "open",
          outcome: null,
        },
      },
    ]);
    expect((await info("brew-site")).items.some((i) => i.kind === "automation")).toBe(false);
    expect(await rows("SELECT COUNT(*) AS n FROM automations")).toEqual([{ n: 0 }]);

    expect(await decide(id!, true)).toEqual({ status: 200, body: { ok: true } });
    expect(await decide(id!, true)).toEqual({ status: 200, body: { ok: true } });
    expect((await info("brew-site")).history.map((v) => [v.id, v.key, v.author, v.rule])).toEqual([[id, "triage", "bot", true]]);
    expect((await cards()).map(({ card }) => [card.state, card.outcome])).toEqual([["closed", "Allowed"]]);
    expect(await rows("SELECT id, connection, event FROM automations")).toEqual([{ id: "triage", connection: "slack", event: "slack.message" }]);
    expect(await decide(id!, false)).toEqual({ status: 409, body: { error: "This change was already decided." } });
  });

  it("moves the bot's revision forward when a rule is allowed after a later change, so the box takes it", async () => {
    await asked("triage what people post in #bugs");
    await connectSlack();
    await bucky({ id: "1", tool: "change_setting", args: { change: triage() } });
    const [id] = await pending();
    await bucky({ id: "2", tool: "change_setting", args: { change: { op: "put", item: { kind: "profile", key: "", body: { name: "brew-site", job: "Calm." } } } } });
    const before = (await info("brew-site")).rev;
    expect(before).toBeGreaterThan(id!);
    expect(await decide(id!, true)).toEqual({ status: 200, body: { ok: true } });
    expect((await info("brew-site")).rev).toBe(before + 1);
  });

  it("drops a declined rule, and one the owner changed since", async () => {
    await asked("triage what people post in #bugs");
    await connectSlack();
    await bucky({ id: "1", tool: "change_setting", args: { change: triage() } });
    const [first] = await pending();
    expect(await decide(first!, false)).toEqual({ status: 200, body: { ok: true } });
    expect((await cards()).map(({ card }) => [card.state, card.outcome])).toEqual([["closed", "Declined"]]);
    expect(await rows("SELECT COUNT(*) AS n FROM automations")).toEqual([{ n: 0 }]);

    await bucky({ id: "2", tool: "change_setting", args: { change: triage() } });
    const [second] = await pending();
    const base = (await info("brew-site")).rev;
    expect((await owner(triage({ from: "owner" }), base)).error).toBeUndefined();
    expect((await cards()).map(({ card }) => [card.state, card.outcome])).toEqual([["closed", "Declined"], ["closed", "Changed again since"]]);
    expect(await decide(second!, true)).toEqual({ status: 409, body: { error: "This setting changed again since, so this change no longer applies." } });
    expect(await rows("SELECT json_extract(body, '$.trigger.from') AS from_ FROM automations")).toEqual([{ from_: "owner" }]);
  });

  it("applies at once what keeps the rule the owner's, or narrows it, and refuses an event its connector does not send", async () => {
    await asked("only me, in #bugs");
    await connectSlack();
    const mine = await bucky({ id: "1", tool: "change_setting", args: { change: triage({ from: "owner" }) } });
    expect(mine.text).toMatch(/^Done: Added rule "Triage" \(change \d+\)\. The owner sees it in this chat with an Undo\.$/);
    expect(await pending()).toEqual([]);
    expect((await cards()).map(({ card }) => card.data.detail)).toEqual(["You post in Slack, in C1\nSort the report into bug or question."]);
    expect(await bucky({ id: "2", tool: "change_setting", args: { change: triage({ event: "mention" }) } })).toEqual({
      ok: false,
      text: 'Slack has no event "mention". Use one of: slack.mention, slack.message.',
    });
  });

  it("lets only the owner allow, never the bot", async () => {
    await asked("triage what people post in #bugs");
    await connectSlack();
    await bucky({ id: "1", tool: "change_setting", args: { change: triage() } });
    const [id] = await pending();
    expect(await bucky({ id: "2", tool: "change_setting", args: { change: { op: "allow", id } } })).toEqual({ ok: false, text: "Invalid setting." });
    expect(await bucky({ id: "3", tool: "undo_change", args: { change: id } })).toEqual({ ok: false, text: "Version not found." });
    expect(await pending()).toEqual([id]);
    expect((await call(`/v1/client/bots/brew-site/changes/${id}`, { method: "POST", body: JSON.stringify({ allow: true }) })).status).toBe(401);
    expect(await pending()).toEqual([id]);
  });
});
