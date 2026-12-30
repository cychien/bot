import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forward } from "../../box/src/bucky";
import { buckyAnswer } from "../../box/src/mcp";
import { DEFAULT_SKILLS } from "../src/defaultSkills";
import { type BotId, legacyIdentity } from "../../gateway/src/identity";
import type { CardView } from "../src/clientwire";
import { Desk, desk } from "../src/desk";
import type { Settings } from "../src/config";
import type { BuckyAnswer, BuckyCall } from "../src/wire";
import { Box, T0, type World, call, device, fakeWorld, inbox, keepsOneConversation, now, reset, rows, setNow, tick, watched } from "./harness";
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
  it("does not confirm a retried save after the owner has removed that memory", async () => {
    await asked("Remember the weekly report prefix.");
    const item = { kind: "memory", key: "reports", body: { title: "Reports", text: "Prefix: BX-912." } };
    const save = { id: "remember", tool: "change_setting" as const, args: { change: { op: "put", item, ifVersion: null } } };
    expect((await bucky(save)).ok).toBe(true);
    const saved = await info("brew-site");
    await owner({ op: "remove", kind: "memory", key: item.key }, saved.rev);
    const replay = await bucky(save);
    expect(replay.ok).toBe(false);
    expect(replay.text).not.toContain("BX-912");
    expect((await info("brew-site")).items).not.toContainEqual(item);
  });

  it("shows a receipt only for a committed chat memory and verifies the live value on repeats and corrections", async () => {
    const { tab } = await asked("以後週報要加前綴。");
    const key = "weekly-prefix";
    const save = (id: string, ifVersion: number | null, body: object) => bucky({
      id, tool: "change_setting", args: { change: { op: "put", ifVersion, item: { kind: "memory", key, body } } },
    });
    const notes = () => rows("SELECT tab, text FROM chat_messages WHERE role = 'note' AND turn = 'c:c1' ORDER BY id");
    const first = { title: "Reports", text: "Prefix: BX-912." };
    expect((await save("invalid", null, {})).ok).toBe(false);
    expect(await notes()).toEqual([]);
    const wrote = await save("new", null, first);
    expect(JSON.parse(wrote.text)).toMatchObject({ verified: "Bucky Memory", key, version: 1, body: first });
    expect(await save("new", null, first)).toEqual(wrote);
    expect(JSON.parse((await save("same", 1, first)).text)).toMatchObject({ unchanged: true, version: 1, body: first });
    expect((await save("conflict", null, first)).ok).toBe(false);
    expect(await notes()).toEqual([{ tab, text: "Saved to Memory" }]);
    const patch = { text: "Prefix: AB-213." };
    const edited = await save("correct", 1, patch);
    expect(JSON.parse(edited.text)).toMatchObject({ version: 2, body: { ...first, ...patch } });
    expect((await save("new", null, first)).ok).toBe(false);
    const removed = await bucky({ id: "forget", tool: "change_setting", args: { change: { op: "remove", kind: "memory", key, ifVersion: 2 } } });
    expect(JSON.parse(removed.text)).toMatchObject({ key, version: 3, body: null });
    expect((await notes()).map(n => n.text)).toEqual(["Saved to Memory", "Saved to Memory", "Removed from Memory"]);
  });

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
    expect(await list()).toEqual([{ ...save.args.change.item, version: 1 }]);
    expect(await list("bot-seo")).toEqual([]);
    const saved = await info("brew-site");
    expect(saved.items).toContainEqual(save.args.change.item);
    expect(saved.history).toMatchObject([{ kind: "memory", key, added: true, author: "bot" }]);
    expect(await cards()).toEqual([]);
    expect(await instructions()).toContain("Keep reports short.");
    await tick(0);
    expect(box.received).toContainEqual({ t: "sync", rev: saved.rev });

    const edit = put("Start with the totals.\nUse euros.");
    const edited = await owner(edit, saved.rev);
    expect(await list()).toEqual([{ ...edit.item, version: 2 }]);
    expect(await instructions()).toContain("Start with the totals.\\nUse euros.");
    expect(await instructions()).not.toContain("Keep reports short.");
    expect(await cards()).toEqual([]);
    const deleted = await owner({ op: "remove", kind: "memory", key }, edited.rev);
    expect(deleted.items.some((i) => i.kind === "memory")).toBe(false);
    expect(await list()).toEqual([]);
    expect(await instructions()).not.toContain("Saved memories");
    expect(deleted.history[0]).toMatchObject({ kind: "memory", key, memoryTitle: "Report format", removed: true, author: "user" });
    await owner({ op: "undo", id: deleted.history[0]!.id }, deleted.rev);
    expect(await list()).toEqual([{ ...edit.item, version: 4 }]);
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
    expect(JSON.parse(reply.text)[0]).toMatchObject({ key: "slack", body: { enabled: true, events: ["slack.mention", "slack.message"] } });
    const other = await bucky({ id: "other", tool: "list_settings", args: { kind: "connector" } }, "bot-seo");
    expect(other.text).not.toContain("Slack Work");
    const apps = JSON.parse(other.text).slice(0, 3);
    expect(apps).toMatchObject(["slack", "github", "google"].map((key) => ({ key, body: { enabled: false, status: "not_connected", use: "request_connector" } })));
    expect(apps.some((app: { body: object }) => "setupUrl" in app.body)).toBe(false);
  });

  it("reports the current bot's GitHub grants on demand and sees a saved access change in the same turn", async () => {
    await asked("Open a pull request for garden");
    await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app" });
    const grant = async (access: "read" | "write") => {
      const response = await call("/v1/client/bots/brew-site/github", {
        method: "PUT", session: "cs_phone", body: JSON.stringify({ installation: 77, repos: [{ id: 501, access }] }),
      });
      expect(response.status).toBe(200);
    };
    const github = async (token = "bot-brew") => {
      const reply = await bucky({ id: crypto.randomUUID(), tool: "list_settings", args: { kind: "connector", key: "github" } }, token);
      return JSON.parse(reply.text)[0].body;
    };
    await grant("read");
    const connection = await github();
    expect(connection.repos).toEqual([{ slug: "cychien/garden", access: "read" }]);
    expect(connection.setupUrl).toBe("https://app.example.com/bots/brew-site/info?section=connections&github");
    expect(connection.use).toContain("Can push");
    expect((await github("bot-seo")).repos).toBeUndefined();
    expect((await bucky({ id: "all", tool: "list_settings", args: { kind: "connector" } })).text).not.toContain("cychien/garden");
    await grant("write");
    expect((await github()).repos).toEqual([{ slug: "cychien/garden", access: "write" }]);
    await desk(env).connectorEdited("brew-site", "github", "toggle", false);
    expect((await github()).repos).toBeUndefined();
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

  it("runs a routine and records it in Activity without a card to undo it", async () => {
    const { box, phone } = await asked("every morning at 01:05 UTC, summarize my inbox");
    const answer = await bucky({ id: "1", tool: "change_setting", args: { change: morning() } });
    const id = (await info("brew-site")).history[0]!.id;
    expect(answer).toEqual({ ok: true, text: `Done: Added routine "Morning brief" (change ${id}). It runs next at 2093-12-07T01:05:01, UTC. Each run starts from the latest of this chat and posts its result back there.` });
    expect(await cards()).toEqual([]);
    expect((await info("brew-site")).history.map((v) => [v.kind, v.key, v.author, v.rule, v.added])).toEqual([["automation", "morning", "bot", undefined, true]]);

    expect(await bucky({ id: "1", tool: "change_setting", args: { change: morning() } })).toEqual(answer);
    expect((await info("brew-site")).history).toHaveLength(1);
    expect(await cards()).toEqual([]);

    expect((await info("brew-site")).synced).toBe(true);
    await tick(DUE - T0);
    expect(box.turns().map((t) => t.turn)).toEqual(["c:c1", `r:brew-site:morning:${DUE}`]);
    const opened = phone.frames.filter((f) => f.t === "event" && f.kind === "tab").map((f) => (f as { tab: { automation?: string; openedBy?: string } }).tab);
    expect(opened.filter((t) => t.automation).map((t) => [t.automation, t.openedBy])).toContainEqual(["morning", "routine"]);
  });

  const later = (body: Record<string, unknown> = {}) => ({ op: "put", ifVersion: null, item: { kind: "automation", key: "later", body: { title: "Check the site", prompt: "See whether it is up", trigger: { on: "once", inMinutes: 10 }, ...body } } });
  const LATER = T0 + 10 * 60_000 + 1_046;

  it("answers a one-time routine in the conversation that asked, once, then forgets it", async () => {
    const { box, phone } = await asked("check the site again in 10 minutes");
    const asking = box.turns()[0]!;
    const answer = await bucky({ id: "1", tool: "change_setting", args: { change: later() } });
    expect(answer).toEqual({ ok: true, text: expect.stringMatching(/^Done: Added routine "Check the site" \(change \d+\)\. It runs next at 2093-12-07T01:10, UTC\.$/) });
    const [run] = (await info("brew-site")).runs;
    expect(run).toMatchObject({ id: "later", lastRunAt: null });
    const due = run!.nextRunAt!;
    expect(due).toBeGreaterThan(T0 + 10 * 60_000 - 1);
    expect(due).toBeLessThan(T0 + 10 * 60_000 + 2_000);

    await watched(phone, () => box.durable({ t: "finished", turn: asking.turn, outcome: { kind: "done" }, reply: "I will.", usage: null, at: T0 }));
    await tick(due - T0);
    const ran = box.turns()[1]!;
    expect(ran).toMatchObject({ turn: `r:brew-site:later:${due}`, session: { id: asking.session.id } });
    expect(ran.text).toBe('The time of your one-time routine "Check the site" has come (Dec 7, 2093, 01:10, UTC). Do it now.\n\nSee whether it is up');
    const after = await info("brew-site");
    expect(after.runs).toEqual([]);
    expect(after.items.filter((i) => i.kind === "automation")).toEqual([]);
    expect(after.history.map((v) => [v.automationTitle, v.added ?? false, v.ran ?? false])).toEqual([["Check the site", false, true], ["Check the site", true, false]]);
    expect(await rows("SELECT COUNT(*) AS n FROM tabs")).toEqual([{ n: 1 }]);

    await box.durable({ t: "accepted", turn: ran.turn });
    await box.durable({ t: "started", turn: ran.turn, session: asking.session.id, at: due });
    await box.durable({ t: "finished", turn: ran.turn, outcome: { kind: "done" }, reply: "It is up.", usage: null, at: due });
    await tick(86_400_000);
    expect(box.turns()).toHaveLength(2);
    expect((await inbox()).items).toMatchObject([{ kind: "finished", summary: "It is up." }]);
    expect(await rows("SELECT closed_at FROM tabs")).toEqual([{ closed_at: null }]);
    expect(phone.lines("brew-site").at(-1)).toEqual(["bot", "It is up."]);
  });

  it("keeps a one-time answer out of the Inbox while the owner has its conversation in front", async () => {
    const { box, phone } = await asked("check the site again in 10 minutes");
    const asking = box.turns()[0]!;
    await bucky({ id: "1", tool: "change_setting", args: { change: later() } });
    await watched(phone, () => box.durable({ t: "finished", turn: asking.turn, outcome: { kind: "done" }, reply: "I will.", usage: null, at: T0 }));
    await phone.send({ t: "focus", bot: "brew-site", tab: null });
    await tick(10 * 60_000 + 2_000);
    const ran = box.turns()[1]!;
    await box.durable({ t: "accepted", turn: ran.turn });
    await box.durable({ t: "started", turn: ran.turn, session: asking.session.id, at: LATER });
    await box.durable({ t: "finished", turn: ran.turn, outcome: { kind: "done" }, reply: "It is up.", usage: null, at: LATER });
    await phone.send({ t: "focus", bot: "brew-site", tab: null, here: true });
    await tick(60_000);
    expect((await inbox()).items).toEqual([]);
  });

  it("moves and cancels a one-time routine, and refuses a time that has passed", async () => {
    const { box } = await asked("check the site again in 10 minutes");
    await bucky({ id: "1", tool: "change_setting", args: { change: later() } });
    const version = JSON.parse((await bucky({ id: "2", tool: "list_settings", args: { kind: "automation", key: "later" } })).text)[0].version;
    const move = (id: string, trigger: object) => bucky({ id, tool: "change_setting", args: { change: { op: "put", ifVersion: version, item: { kind: "automation", key: "later", body: { trigger } } } } });
    expect(await move("3", { on: "once", at: "2093-12-07T00:30" })).toEqual({ ok: false, text: "2093-12-07T00:30 has already passed: it is 2093-12-07T01:00 in UTC. Choose a later time." });
    expect((await move("4", { on: "once", inMinutes: 30 })).ok).toBe(true);
    await tick(11 * 60_000);
    expect(box.turns()).toHaveLength(1);
    await owner({ op: "remove", kind: "automation", key: "later" }, (await info("brew-site")).rev);
    await tick(60 * 60_000);
    expect(box.turns()).toHaveLength(1);
  });

  it("refuses what the rules do not allow, with the reason, and changes nothing", async () => {
    await asked("set things up");
    const bad = (extra: Record<string, unknown>) => bucky({ id: crypto.randomUUID(), tool: "change_setting", args: { change: morning(extra) } });
    expect(await bad({ trigger: { on: "schedule", cron: "0 25 * * *", timezone: "UTC" } })).toEqual({ ok: false, text: '"25" is not a valid hour.' });
    expect(await bad({ trigger: { on: "schedule", cron: "0 9 * * *", timezone: "Taipei" } })).toEqual({ ok: false, text: "Taipei is not a timezone. Use one such as Asia/Taipei or Europe/London." });
    expect(await bad({ trigger: { on: "event", event: "mention", connection: "slack" } })).toEqual({ ok: false, text: "This bot has no Slack connector. Connect it in Bot info > Connections first." });
    expect(await bucky({ id: "2", tool: "change_setting", args: {} })).toEqual({ ok: false, text: "Choose a setting to change." });
    expect(await bucky({ id: "3", turn: null, tool: "change_setting", args: { change: morning() } })).toEqual({ ok: false, text: "Settings can be changed only while a turn of this bot runs." });
    expect(await bucky({ id: "4", turn: "c:other", tool: "change_setting", args: { change: morning() } })).toEqual({ ok: false, text: "Settings can be changed only while a turn of this bot runs." });
    const stranger = await call("/v1/box/change", { method: "POST", origin: null, headers: { authorization: "Bearer nope" }, body: "{}" });
    expect(stranger.status).toBe(401);
    expect((await info("brew-site")).history).toEqual([]);
    expect(await cards()).toEqual([]);
  });

  it("restores a role through Activity without posting a card", async () => {
    await asked("be more cheerful from now on");
    await owner({ op: "put", item: { kind: "profile", key: "", body: { name: "brew-site", job: "Calm and brief." } } }, (await info("brew-site")).rev);
    await bucky({ id: "1", tool: "change_setting", args: { change: { op: "put", item: { kind: "profile", key: "", body: { name: "brew-site", job: "Cheerful, with an emoji now and then." } } } } });
    expect(await cards()).toEqual([]);
    const version = (await info("brew-site")).history[0]!.id;

    const undone = await owner({ op: "undo", id: version });
    expect(undone.error).toBeUndefined();
    expect(undone.items.find((i) => i.kind === "profile")!.body).toEqual({ name: "brew-site", job: "Calm and brief." });
    expect(await cards()).toEqual([]);
    const again = await owner({ op: "undo", id: version });
    expect(again.history.map((v) => v.id)).toEqual(undone.history.map((v) => v.id));
  });

  it("keeps the bot's undo in the version history without a card", async () => {
    await asked("add a morning brief");
    await bucky({ id: "1", tool: "change_setting", args: { change: morning() } });
    await owner(morning({ title: "Inbox" }), (await info("brew-site")).rev);

    const undo = await bucky({ id: "2", tool: "undo_change", args: { change: (await info("brew-site")).history[0]!.id } });
    expect(await cards()).toEqual([]);
    expect(undo.text).toMatch(/^Done: Undid a change to routine "Morning brief" \(change \d+\)\. It runs next at 2093-12-07T01:05:01, UTC\./);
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
    const items = JSON.parse(all.text);
    expect(items.filter((i: { kind: string }) => i.kind !== "connector")).toEqual([
      { kind: "profile", key: "", body: { name: "brew-site", job: "" } },
      { kind: "automation", key: "morning", version: 1, body: { title: "Morning brief", prompt: "Summarize the inbox", trigger: { on: "schedule", cron: "5 1 * * *", timezone: "UTC" }, conversation: "new", harness: null, model: null, effort: null, enabled: true }, nextRun: "2093-12-07T01:05:01.123Z" },
      { kind: "skill", key: "brief", version: 1, body: { description: "How to write a brief", files: [{ path: "SKILL.md" }] } },
    ]);
    expect(items.slice(3).map((item: { key: string }) => item.key)).toEqual(["slack", "github", "google", "meta", "stripe", "api", "env", "webhook", "mail"]);
    expect(items.at(-3).body).toMatchObject({ provider: "env", status: "not_connected", use: "request_connector", enabled: false });
    expect(items.at(-1).body).toMatchObject({ provider: "mail", status: "not_connected", use: expect.stringContaining("the owner has nothing to do"), enabled: false });
    expect(JSON.parse((await list({ kind: "skill", key: "brief" })).text)[0].body.files[0].text).toBe("---\ndescription: How to write a brief\n---\nShort.");
    expect(await list({ kind: "rule" })).toEqual({ ok: false, text: 'There is no kind "rule". Use one of: profile, skill, memory, automation, ability, connector.' });
    expect(await list({ kind: "skill", key: "nope" })).toEqual({ ok: false, text: "There is no skill named nope." });
  });
});

describe("a connection the bot asked for", () => {
  const HOST = "api.todoist.com";
  const definition = { host: HOST, auth: "bearer" };
  const request = (turn = "c:c1", extra: object = {}) => bucky({
    id: crypto.randomUUID(), turn, tool: "request_connector", args: { id: "todoist", provider: "api", reason: "Read your tasks.", definition, ...extra },
  });
  const edit = async (body: object) => {
    const res = await call("/v1/client/bots/brew-site/connectors/todoist", { session: "cs_phone", method: "POST", body: JSON.stringify(body) });
    expect(res.ok).toBe(true);
    await tick(0);
  };
  const connect = (secret = "todoist-key-1") => edit({ op: "connect", provider: "api", definition, operations: ["request"], secret });
  const finish = (box: Box, turn = "c:c1") => box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "Make a key in Todoist, then connect it.", usage: null, at: now() });
  const start = async (box: Box, n: number) => {
    const { turn, session } = box.turns()[n]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: now() });
    return turn;
  };
  const requests = async (tab: string) => (await rows("SELECT card FROM chat_messages WHERE tab = ? AND role = 'card' ORDER BY id", tab)).map((r) => JSON.parse(String(r.card)));
  const notes = async (tab: string) => (await rows("SELECT text FROM chat_messages WHERE tab = ? AND role = 'note' ORDER BY id", tab)).map((r) => String(r.text));

  it("reaches the phone once, and the bot carries on by itself when the owner connects it", async () => {
    const { sub, read } = await subscriber("https://push.example/phone");
    const subscription = { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } };
    expect((await call("/v1/client/push", { method: "POST", session: "cs_phone", body: JSON.stringify({ subscription }) })).ok).toBe(true);
    const { box, tab } = await asked("What is on my Todoist?");
    const session = box.turns()[0]!.session.id;
    const answer = await request();
    expect(answer.text).toContain("https://app.example.com/bots/brew-site/info?section=connections&review=todoist");
    expect(answer.text).toContain("carry on by yourself");
    expect(await request()).toEqual(answer);
    const card = { id: expect.stringMatching(/^c:/), ability: "bucky", card: "connect", data: { id: "todoist", title: `Connect ${HOST}`, reason: "Read your tasks." } };
    expect(await requests(tab)).toEqual([{ ...card, state: "open", outcome: null }]);
    await finish(box);
    await vi.waitFor(() => expect(world.pushes.length).toBeGreaterThan(0));
    expect(await Promise.all(world.pushes.map(async (p) => JSON.parse(await read(p.body)).body))).toEqual([expect.stringContaining(`Connect ${HOST}`)]);

    await connect();
    expect(box.turns()).toHaveLength(2);
    const next = box.turns()[1]!;
    expect(next.session.id).toBe(session);
    expect(next.text).toContain(`The owner connected ${HOST}`);
    expect(next.text).toContain('"todoist"');
    expect(await requests(tab)).toEqual([{ ...card, state: "closed", outcome: "Connected" }]);
    expect(await notes(tab)).toEqual([]);
    expect((await inbox()).items).toEqual([]);

    await connect("todoist-key-2");
    expect(box.turns()).toHaveLength(2);
  });

  it("carries on by itself once the owner connected a built-in app, without a note beside the card", async () => {
    const { box, tab } = await asked("Watch the feedback channel.");
    expect((await bucky({ id: "ask", tool: "request_connector", args: { id: "slack", provider: "slack", reason: "Read #feedback." } })).ok).toBe(true);
    expect((await inbox("?filter=actions")).items).toMatchObject([{ kind: "connection", summary: "Connect Slack" }]);
    await finish(box);
    await desk(env).connectionChanged("brew-site", { id: "slack", provider: "slack", label: "Garden Co" }, "slack");
    await tick(0);
    expect(await requests(tab)).toMatchObject([{ data: { id: "slack" }, state: "closed", outcome: "Connected" }]);
    expect(await notes(tab)).toEqual([]);
    expect(box.turns().at(-1)!.text).toContain("The owner connected Garden Co");
    expect((await inbox("?filter=actions")).items).toEqual([]);
  });

  it("leaves the request behind once the owner closes its card, and wakes nothing", async () => {
    const { box, tab } = await asked("Watch the feedback channel.");
    await bucky({ id: "ask", tool: "request_connector", args: { id: "slack", provider: "slack", reason: "Read #feedback." } });
    await finish(box);
    const [card] = await requests(tab);
    const closed = await call(`/v1/client/cards/${encodeURIComponent(card.id)}`, { session: "cs_phone", method: "POST", body: JSON.stringify({ action: "bucky.resolve", params: { resolve: "dismissed" } }) });
    expect(closed.status).toBe(200);
    expect(await requests(tab)).toMatchObject([{ state: "closed", outcome: "Dismissed" }]);
    expect((await inbox("?filter=actions")).items).toEqual([]);
    await desk(env).connectionChanged("brew-site", { id: "slack", provider: "slack", label: "Garden Co" }, "slack");
    await tick(0);
    expect(box.turns()).toHaveLength(1);
    expect((await notes(tab)).at(-1)).toMatch(/^Connected to Garden Co\./);
  });

  it("waits for the turn that asked to end before the bot carries on", async () => {
    const { box } = await asked("What is on my Todoist?");
    await request();
    await connect();
    expect(box.turns()).toHaveLength(1);
    await finish(box);
    await tick(0);
    expect(box.turns().map((t) => t.text)).toEqual(["What is on my Todoist?", expect.stringContaining(`The owner connected ${HOST}`)]);
  });

  it("does not carry on when the owner declines", async () => {
    const { box, phone, tab } = await asked("What is on my Todoist?");
    await request();
    await edit({ op: "remove" });
    expect(await requests(tab)).toMatchObject([{ state: "closed", outcome: "Declined" }]);
    await watched(phone, () => finish(box));
    expect((await inbox()).items).toEqual([]);
    expect(box.turns()).toHaveLength(1);
  });

  it("may save the alert that the owner asked for, and tells them when the work fails", async () => {
    const { box } = await asked("Tell me when a Todoist task is overdue.");
    await request();
    await finish(box);
    await connect();
    const turn = await start(box, 1);
    const change = morning({ alert: { when: "A Todoist task is overdue" } });
    expect(await bucky({ id: "alert", turn, tool: "change_setting", args: { change } })).toMatchObject({ ok: true });
    await box.durable({ t: "finished", turn, outcome: { kind: "error", message: "The model did not answer." }, reply: "", usage: null, at: now() });
    expect((await inbox()).items).toMatchObject([{ kind: "error" }]);
  });

  it.each([
    { extra: {}, kind: "routine" },
    { extra: { inbox: false }, kind: null },
    { extra: { alert: { when: "A Todoist task is overdue" } }, kind: "alert" },
  ])("delivers what a routine finds after the owner connects the service (%j)", async ({ extra, kind }) => {
    const box = await Box.connect("bot-brew", { caps: ["config"] });
    const phone = await device();
    await owner(morning(extra), 0);
    await tick(DUE - T0);
    const report = (turn: string, result: string) => bucky({ id: crypto.randomUUID(), turn, tool: "report_condition", args: { result } });
    const run = await start(box, 0);
    await request(run);
    if (kind === "alert") expect(await report(run, "unknown")).toMatchObject({ ok: true });
    await finish(box, run);
    const tab = (await inbox()).items[0]!.tab;
    await phone.send({ t: "tab", op: "reopen", bot: "brew-site", tab });
    await connect();
    const turn = await start(box, 1);
    const change = morning({ ...extra, title: "Changed by a run", alert: { when: "Anything" } });
    expect(await bucky({ id: "change", turn, tool: "change_setting", args: { change } })).toMatchObject({ ok: false });
    if (kind === "alert") expect(await report(turn, "matched")).toMatchObject({ ok: true });
    await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "Two tasks are overdue.", usage: null, at: now() });
    expect((await inbox()).items).toMatchObject(kind ? [{ kind, summary: "Two tasks are overdue." }] : []);
    expect(await rows("SELECT closed_at FROM tabs WHERE id = ?", tab)).toEqual([{ closed_at: null }]);
  });

  it("asks for a new key when the service refuses the saved one, and carries on once the owner replaces it", async () => {
    const { box, phone } = await asked("What is on my Todoist?");
    await request();
    expect((await request("c:c1", { replace: true })).ok).toBe(false);
    await connect();
    await watched(phone, () => finish(box));
    const { turn, session } = box.turns()[1]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: now() });
    const waiting = async () => (await info("brew-site")).connections!.find((c) => c.id === "todoist")!.waiting;
    expect(await waiting()).toBeUndefined();
    expect(await bucky({ id: "replace", turn, tool: "request_connector", args: { id: "todoist", provider: "api", reason: "Todoist refused the key.", replace: true } }))
      .toMatchObject({ ok: true, text: expect.stringContaining("review=todoist") });
    expect(await waiting()).toBe(true);
    expect((await inbox()).items).toMatchObject([{ kind: "connection" }]);
    await finish(box, turn);
    expect(box.turns()).toHaveLength(2);

    await connect("todoist-key-2");
    expect(await waiting()).toBeUndefined();
    expect((await inbox()).items).toEqual([]);
    expect(box.turns()).toHaveLength(3);
    expect(box.turns()[2]).toMatchObject({ session: { id: session.id }, text: expect.stringContaining(`The owner connected ${HOST}`) });
  });

  it("withdraws a request for a new key once the saved one works, but not one for another key", async () => {
    const { box, phone } = await asked("What is on my Todoist?");
    await request();
    await connect();
    await watched(phone, () => finish(box));
    const { turn, session } = box.turns()[1]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: now() });
    const use = () => bucky({ id: crypto.randomUUID(), turn, tool: "call_connector", args: { id: "todoist", operation: "request", input: { method: "GET", path: "/api/v1/tasks" } } });
    expect((await request(turn, { replace: true })).ok).toBe(true);
    expect((await use()).ok).toBe(true);
    expect((await inbox()).items).toEqual([]);
    expect((await request(turn, { definition: { host: HOST, auth: "headers", fields: [{ key: "admin", header: "X-Admin-Token" }] } })).ok).toBe(true);
    expect((await use()).ok).toBe(true);
    expect((await inbox()).items).toMatchObject([{ kind: "connection" }]);
    await finish(box, turn);
    expect(box.turns()).toHaveLength(2);
  });

  it("carries on where it was asked for last", async () => {
    const { box, phone } = await asked("What is on my Todoist?");
    await request();
    await request();
    await finish(box);
    await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: "later" });
    await phone.send({ t: "send", bot: "brew-site", tab: "later", clientId: "c2", text: "Any Todoist tasks for today?" });
    const second = box.turns()[1]!;
    await box.durable({ t: "accepted", turn: second.turn });
    await box.durable({ t: "started", turn: second.turn, session: second.session.id, at: now() });
    expect((await request(second.turn)).text).toContain("review=todoist");
    await finish(box, second.turn);
    expect((await inbox()).items).toMatchObject([{ kind: "connection", tab: "later" }]);
    await connect();
    expect(box.turns().slice(2).map((t) => t.session.id)).toEqual([second.session.id]);
  });

  it("is asked for once by a routine, however often it runs", async () => {
    const { sub } = await subscriber("https://push.example/phone");
    const subscription = { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } };
    expect((await call("/v1/client/push", { method: "POST", session: "cs_phone", body: JSON.stringify({ subscription }) })).ok).toBe(true);
    const box = await Box.connect("bot-brew", { caps: ["config"] });
    await owner(morning(), 0);
    const run = async (n: number) => {
      const { turn, session } = box.turns()[n]!;
      await box.durable({ t: "accepted", turn });
      await box.durable({ t: "started", turn, session: session.id, at: now() });
      expect((await request(turn)).text).toContain("review=todoist");
      expect(await bucky({ id: "quiet", turn, tool: "finish_silently", args: {} })).toMatchObject({ ok: true });
      await finish(box, turn);
      await tick(0);
      return inbox();
    };
    await tick(DUE - T0);
    const first = await run(0);
    expect(first.items).toMatchObject([{ kind: "connection" }]);
    await tick(24 * 60 * MINUTE);
    expect(await run(1)).toEqual(first);
    await vi.waitFor(() => expect(world.pushes.length).toBeGreaterThan(0));
    expect(world.pushes).toHaveLength(1);
  });

  it.each(["approve", "decline"] as const)("asks for another key of a connection it has, and the owner can %s it", async (op) => {
    const { box, phone } = await asked("Move my Todoist tasks");
    await request();
    await connect();
    await watched(phone, () => finish(box));
    const { turn, session } = box.turns()[1]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: now() });
    const fields = [{ key: "admin", header: "X-Admin-Token" }];
    expect((await request(turn, { definition: { host: HOST, auth: "headers", fields } })).text).toContain("carry on by yourself");
    await finish(box, turn);
    const expansion = (await info("brew-site")).connections![0]!.expansion!;
    await edit({ op, definition, expansion, ...(op === "approve" && { secret: { admin: "todoist-admin-key" } }) });
    expect((await inbox()).items).toEqual([]);
    expect(box.turns().slice(2).map((t) => t.text)).toEqual(op === "approve" ? [expect.stringContaining(`The owner connected ${HOST}`)] : []);
  });

  it("says how to get a connection that is not there", async () => {
    await asked("What is on my Todoist?");
    const missing = await bucky({ id: "look", tool: "list_settings", args: { kind: "connector", key: "todoist" } });
    expect(missing).toEqual({ ok: false, text: expect.stringContaining("There is no connection named todoist.") });
    expect(missing.text).toContain("request_connector");
  });
});

describe("revising a task in chat", () => {
  const send = (call: BuckyCall) => forward(new URL("wss://app.example.com/v1/box/connect"), "bot-brew", call, (input, init) => exports.default.fetch(input, init));
  const change = (change: object, turn = "c:c1", id: string = crypto.randomUUID()) => send({ id, turn, tool: "change_setting", args: { change } });
  const list = async (args = {}, turn = "c:c1") => {
    const result = await send({ id: crypto.randomUUID(), turn, tool: "list_settings", args });
    expect(result.ok).toBe(true);
    return JSON.parse(result.text);
  };
  const update = (body: object, ifVersion: number) => ({ op: "put", item: { kind: "automation", key: "morning", body }, ifVersion });
  const later = { on: "schedule", cron: "10 1 * * *", timezone: "UTC" };

  it.each(DEFAULT_SKILLS)("saves the $key example through the bot tools, revises it in place and can undo the revision", async skill => {
    await asked(`/${skill.key}`);
    const example = JSON.parse(skill.files[0]!.text.split("```json")[1]!.split("```")[0]!).change;
    const { kind, key } = example.item;
    expect((await change(example)).ok).toBe(true);
    const [saved] = await list({ kind, key });
    expect(saved).toMatchObject({ ...example.item, version: 1 });
    const files = [...saved.body.files, { path: "references/format.md", text: "Use a table." }];
    const edit = { op: "put", ifVersion: saved.version, item: { kind, key, body: { files } } };
    expect((await change(edit)).ok).toBe(true);
    expect(await list({ kind })).toMatchObject([{ key, version: 2 }]);
    expect(await list({ kind, key })).toMatchObject([{ body: { files } }]);
    expect((await change(edit)).ok).toBe(false);
    const settings = await info("brew-site");
    const undone = await owner({ op: "undo", id: settings.history[0]!.id }, settings.rev);
    expect(undone.error).toBeUndefined();
    expect(await list({ kind, key })).toEqual([{ ...saved, version: 3 }]);
  });

  it("records dependency-only edits without resetting a due routine or resyncing unchanged files", async () => {
    const { box } = await asked("把早報和報表格式的依賴補上。");
    const memory = { kind: "memory", key: "language" };
    const skill = { kind: "skill", key: "format" };
    const files = [{ path: "SKILL.md", text: "---\ndescription: Format reports\n---\nUse headings." }];
    await owner({ op: "put", item: { ...memory, body: { title: "Language", text: "Use Chinese." } } }, (await info("brew-site")).rev);
    const saved = await owner({ op: "put", item: { ...skill, body: { files } } }, (await info("brew-site")).rev);
    await box.send({ t: "synced", rev: saved.rev, ok: true, detail: null });
    const syncCount = () => box.received.filter(f => f.t === "sync").length;
    const before = syncCount();
    const link = { op: "put", item: { ...skill, body: {} }, ifVersion: 1, dependsOn: [memory] };
    expect((await change(link)).ok).toBe(true);
    await tick(0);
    expect(syncCount()).toBe(before);
    expect(await list(skill)).toMatchObject([{ version: 2, body: { files }, dependsOn: [memory] }]);
    await owner(morning(), (await info("brew-site")).rev);
    setNow(DUE + 1000);
    expect((await change({ ...update({}, 1), dependsOn: [skill] })).ok).toBe(true);
    await tick(0);
    expect(box.turns().map(t => t.turn)).toEqual(["c:c1", `r:brew-site:morning:${DUE}`]);
  });

  it("tracks prerequisites across tasks, prompt edits, pauses, shared use and Undo", async () => {
    await asked("早報跟晚報都要用同一套回饋分類。");
    const memory = { kind: "memory", key: "feedback" };
    const skill = { kind: "skill", key: "feedback" };
    const brief = { kind: "automation", key: "morning" };
    const evening = { kind: "automation", key: "evening" };
    const files = [{ path: "SKILL.md", text: "---\ndescription: Classify feedback\n---\nRead the saved grouping." }];
    const create = (item: object, dependsOn: object[] = []) => change({ op: "put", item, dependsOn, ifVersion: null });
    const remove = (ref: object, ifVersion = 1) => change({ op: "remove", ...ref, ifVersion });
    expect((await create({ ...memory, body: { title: "Grouping", text: "Group by team." } })).ok).toBe(true);
    expect((await create({ ...skill, body: { files } }, [memory])).ok).toBe(true);
    expect((await create(morning({ prompt: "Summarize feedback." }).item, [skill])).ok).toBe(true);
    expect((await create({ ...evening, body: morning({ title: "Evening", prompt: "Review feedback.", enabled: false }).item.body }, [skill])).ok).toBe(true);
    expect(await list(skill)).toMatchObject([{ dependsOn: [memory], dependents: [evening, brief] }]);
    expect(await list(memory)).toMatchObject([{ dependents: [skill] }]);
    expect((await change(update({ prompt: "Report counts only." }, 1))).ok).toBe(true);
    expect(await list(brief)).toMatchObject([{ dependsOn: [skill], version: 2 }]);
    expect((await remove(brief, 2)).ok).toBe(true);
    expect(await remove(skill)).toMatchObject({ ok: false, text: expect.stringContaining("evening") });
    expect((await remove(memory)).ok).toBe(false);
    const detached = await change({ op: "put", item: { ...evening, body: {} }, ifVersion: 1, dependsOn: [] });
    expect(detached.ok).toBe(true);
    expect((await list(skill))[0]).not.toHaveProperty("dependents");
    const id = (await info("brew-site")).history[0]!.id;
    expect((await owner({ op: "undo", id })).error).toBeUndefined();
    expect(await list(skill)).toMatchObject([{ dependents: [evening] }]);
    expect((await remove(evening, 3)).ok).toBe(true);
    expect((await remove(skill)).ok).toBe(true);
    const removedSkill = (await info("brew-site")).history[0]!.id;
    expect((await remove(memory)).ok).toBe(true);
    const removedMemory = (await info("brew-site")).history[0]!.id;
    expect((await owner({ op: "undo", id: removedSkill })).error).toContain("memory:feedback");
    expect((await owner({ op: "undo", id: removedMemory })).error).toBeUndefined();
    expect((await owner({ op: "undo", id: removedSkill })).error).toBeUndefined();
    expect(await list(memory)).toMatchObject([{ dependents: [skill] }]);
  });

  it("protects the input trigger, tracks its connector and rejects cycles without a partial write", async () => {
    await asked("週報根據 Slack 收集的回饋產生。");
    await desk(env).connectionChanged("brew-site", { id: "slack", provider: "slack", label: "Slack" }, "slack");
    const slack = { kind: "connector", key: "slack" };
    const collect = { kind: "automation", key: "collect" };
    const brief = { kind: "automation", key: "morning" };
    const trigger = { on: "event", connection: "slack", event: "slack.message", place: "C1" };
    const body = { title: "Collect", prompt: "Collect feedback.", trigger };
    const creation = await change({ op: "put", item: { ...collect, body }, ifVersion: null });
    expect(creation.ok).toBe(true);
    const initial = (await info("brew-site")).history[0]!.id;
    expect((await change({ ...morning({ prompt: "Review feedback." }), ifVersion: null, dependsOn: [collect, collect] })).ok).toBe(true);
    const saved = await info("brew-site");
    expect(await list(brief)).toMatchObject([{ dependsOn: [collect] }]);
    expect(await list(collect)).toMatchObject([{ dependsOn: [slack], dependents: [brief] }]);
    expect(await list(slack)).toMatchObject([{ dependents: [collect] }]);
    const cycle = { op: "put", item: { ...collect, body: { enabled: false } }, ifVersion: 1, dependsOn: [brief] };
    expect(await change(cycle)).toMatchObject({ ok: false, text: expect.stringContaining("cycle") });
    expect((await owner({ op: "undo", id: initial })).error).toContain("automation:morning");
    expect((await owner({ op: "remove", ...collect }, saved.rev)).error).toContain("automation:morning");
    expect((await info("brew-site")).history).toEqual(saved.history);
    const edited = await owner(morning({ prompt: "Report trends." }), saved.rev);
    expect(edited.error).toBeUndefined();
    expect(await list(brief)).toMatchObject([{ dependsOn: [collect], version: 2 }]);
    expect((await change({ ...update({}, 1), dependsOn: [] })).ok).toBe(false);
    expect((await change({ ...update({}, 2), dependsOn: [slack] })).ok).toBe(true);
    expect((await change({ op: "remove", ...collect, ifVersion: 1 })).ok).toBe(true);
    expect(await list(slack)).toMatchObject([{ dependents: [brief] }]);
  });

  it("rejects unknown, foreign and malformed links, including cycles through legacy skill names", async () => {
    await asked("把早報連到報告格式。");
    await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app" });
    const foreign = { kind: "memory", key: "private" };
    const other = await desk(env).configure("seo", "seo-private", { op: "put", item: { ...foreign, body: { title: "Private", text: "Not shared" } } }, "user");
    expect(other.error).toBeUndefined();
    const brief = { kind: "automation", key: "morning" };
    for (const dependsOn of [[foreign], [{ ...foreign, scope: "seo" }], [brief], [{ kind: "connector", key: "missing" }], [null], "skill"]) {
      expect((await change({ ...morning(), ifVersion: null, dependsOn })).ok).toBe(false);
    }
    expect((await info("brew-site")).history).toEqual([]);
    expect((await change({ ...morning({ prompt: "Use $brief to summarize." }), ifVersion: null })).ok).toBe(true);
    const skill = { kind: "skill", key: "brief" };
    const files = [{ path: "SKILL.md", text: "---\ndescription: Report format\n---\nUse bullets." }];
    const put = { op: "put", item: { ...skill, body: { files } }, ifVersion: null };
    expect((await change({ ...put, dependsOn: [brief] })).ok).toBe(false);
    expect((await change(put)).ok).toBe(true);
    expect(await list(brief)).toMatchObject([{ dependsOn: [skill] }]);
    expect(await list(skill)).toMatchObject([{ dependents: [brief], usedBy: ["morning"] }]);
    expect((await change({ ...update({}, 1), dependsOn: [] })).ok).toBe(true);
    expect((await change({ op: "remove", ...skill, ifVersion: 1 })).ok).toBe(false);
  });

  it("catches a renamed copy before two briefs can run, but allows a requested second delivery", async () => {
    const { box } = await asked("原本的早報保留，台北時間 9:10 要再送一份。");
    await owner(morning(), (await info("brew-site")).rev);
    const copy = { op: "put", ifVersion: null, item: { ...morning({ title: "Inbox digest", prompt: "Summarize  the INBOX", trigger: later }).item, key: "digest" } };
    const result = await change(copy);
    expect(result.ok).toBe(false);
    expect(result.text).toContain("morning");
    expect((await info("brew-site")).runs.map(r => r.id)).toEqual(["morning"]);
    expect((await change({ ...copy, separate: true })).ok).toBe(true);
    await tick(11 * MINUTE);
    expect(box.turns().filter(t => t.turn.startsWith("r:"))).toHaveLength(2);
  });

  it("changes just the time without losing the conversation or model", async () => {
    const { box } = await asked("早報延後五分鐘，其他都一樣。");
    await owner(morning({ harness: "codex", model: "gpt-5", effort: "high" }), (await info("brew-site")).rev);
    await keepsOneConversation("brew-site", "morning");
    const [original] = await list({ kind: "automation" });
    const edit = update({ trigger: { cron: later.cron } }, original.version);
    const result = await change(edit, "c:c1", "edit");
    expect(result.ok).toBe(true);
    expect(await change(edit, "c:c1", "edit")).toEqual(result);
    expect(await change({ ...edit, ifVersion: 2 })).toMatchObject({ ok: true, text: expect.stringContaining("already matches") });
    const settings = await info("brew-site");
    expect(settings.items.find(i => i.key === "morning")?.body).toEqual({ ...original.body, trigger: later });
    expect(settings.history.map(v => v.key)).toEqual(["morning", "morning"]);
    expect(settings.runs).toHaveLength(1);
    await tick(6 * MINUTE);
    expect(box.turns()).toHaveLength(1);
    await tick(5 * MINUTE);
    expect(box.turns()).toHaveLength(2);
  });

  it("points back to matching skills and memories and leaves unrelated tasks alone", async () => {
    await asked("週報以後改成用歐元。");
    const skill = { kind: "skill", key: "weekly", body: { description: "Weekly report", files: [{ path: "SKILL.md", text: "---\ndescription: Weekly report\n---\nRead the ledger." }] } };
    const memory = { kind: "memory", key: "currency", body: { title: "Report currency", text: "Use dollars." } };
    for (const item of [skill, memory]) {
      expect((await change({ op: "put", item, ifVersion: null })).ok).toBe(true);
      const copy = { ...item, key: "another" };
      expect(await change({ op: "put", item: copy, ifVersion: null })).toMatchObject({ ok: false, text: expect.stringContaining(item.key) });
    }
    const edit = { ...memory, body: { text: "Use euros." } };
    expect((await change({ op: "put", item: edit, ifVersion: 1 })).ok).toBe(true);
    expect(await list({ kind: "memory" })).toEqual([{ ...edit, body: { title: memory.body.title, text: "Use euros." }, version: 2 }]);
    expect(await list({ kind: "skill", key: skill.key })).toEqual([{ ...skill, version: 1 }]);
  });

  it("uses the current version to avoid overwriting, deleting or resurrecting another edit", async () => {
    await asked("早報只列出未讀信件。");
    const created = await owner(morning(), (await info("brew-site")).rev);
    const [brief] = await list({ kind: "automation" });
    const edited = await owner(morning({ title: "Revised" }), created.rev);
    const remove = { op: "remove", kind: "automation", key: brief.key, ifVersion: brief.version };
    const patch = { prompt: "Summarize unread mail" };
    for (const input of [remove, update(patch, brief.version), { ...morning(), ifVersion: null }]) {
      expect(await change(input)).toMatchObject({ ok: false, text: expect.stringContaining("list_settings") });
    }
    expect((await info("brew-site")).history).toEqual(edited.history);
    const [latest] = await list({ kind: "automation" });
    expect((await change(update(patch, latest.version))).ok).toBe(true);
    const [saved] = await list({ kind: "automation" });
    expect(saved.body).toEqual({ ...latest.body, ...patch });
    await owner({ op: "remove", kind: "automation", key: brief.key }, (await info("brew-site")).rev);
    expect((await change({ ...morning(patch), ifVersion: saved.version })).ok).toBe(false);
    expect(await list({ kind: "automation" })).toEqual([]);
  });

  it("keeps a paused brief paused through edits and only resumes it in the owner's chat", async () => {
    const { box } = await asked("把暫停的早報改成 9:10，再恢復執行。");
    await owner(morning({ enabled: false }), (await info("brew-site")).rev);
    expect((await change(update({ trigger: { cron: later.cron } }, 1))).ok).toBe(true);
    expect(await list({ kind: "automation" })).toMatchObject([{ version: 2, body: { enabled: false, trigger: later }, nextRun: null }]);
    const other = { ...morning({ title: "Weekly", prompt: "Review the past week" }).item, key: "weekly" };
    await owner({ op: "put", item: other }, (await info("brew-site")).rev);
    await tick(6 * MINUTE);
    const run = box.turns()[1]!;
    await box.durable({ t: "accepted", turn: run.turn });
    const resume = update({ enabled: true }, 2);
    expect((await change(resume, run.turn)).ok).toBe(false);
    expect((await change({ op: "remove", kind: "automation", key: "morning", ifVersion: 2 }, run.turn)).ok).toBe(false);
    expect((await change(resume)).ok).toBe(true);
    await tick(5 * MINUTE);
    expect(box.turns().map(t => t.turn)).toEqual(["c:c1", run.turn, expect.stringContaining("r:brew-site:morning:")]);
  });

  it("removes an already paused brief without running it and keeps Undo", async () => {
    const { box } = await asked("之前暫停的早報以後不用了。");
    await owner(morning({ enabled: false }), (await info("brew-site")).rev);
    expect(await change({ op: "remove", kind: "automation", key: "morning", ifVersion: 1 })).toMatchObject({ ok: true });
    const removed = await info("brew-site");
    expect(removed.runs).toEqual([]);
    expect(removed.history[0]).toMatchObject({ key: "morning", removed: true });
    const restored = await owner({ op: "undo", id: removed.history[0]!.id }, removed.rev);
    expect(restored.runs).toMatchObject([{ id: "morning", nextRunAt: null }]);
    await tick(6 * MINUTE);
    expect(box.turns()).toHaveLength(1);
  });

  it("stops just delivery, then retires the remaining workflow without losing records or access", async () => {
    const { box, phone } = await asked("不用再送回饋早報，但 Slack 上的回饋繼續收。");
    await desk(env).connectionChanged("brew-site", { id: "slack", provider: "slack", label: "Slack" }, "slack");
    const files = [{ path: "SKILL.md", text: "---\ndescription: Process customer feedback\n---\nSummarize feedback." }];
    const skill = { kind: "skill", key: "feedback", body: { files } };
    const memory = { kind: "memory", key: "grouping", body: { title: "Feedback grouping", text: "Group feedback by product." } };
    const collect = {
      kind: "automation", key: "collect", body: {
        title: "Collect", prompt: "Use the $feedback skill to record this report.",
        trigger: { on: "event", event: "slack.message", connection: "slack", place: "C1", from: "anyone", reply: "silent" },
      },
    };
    const report = morning({ prompt: "Summarize with $feedback. Follow $feedback for totals." }).item;
    for (const item of [skill, memory, collect, report]) {
      const result = await owner({ op: "put", item }, (await info("brew-site")).rev);
      expect(result.error).toBeUndefined();
    }
    const storage = (turn: string, args: object) => bucky({ id: crypto.randomUUID(), turn, tool: "storage", args: { ...args, key: "feedback/123" } });
    const record = await storage("c:c1", { op: "put", value: { reports: 3 }, version: null });
    expect(record.ok).toBe(true);
    const remove = ({ kind, key }: { kind: string; key: string }) => ({ op: "remove", kind, key, ifVersion: 1 });
    expect(await list({ kind: "skill" })).toMatchObject([{ usedBy: ["collect", "morning"] }]);
    expect((await change(remove(report))).ok).toBe(true);
    expect(await list({ kind: "skill", key: "feedback" })).toMatchObject([{ usedBy: ["collect"], body: { files } }]);
    expect(await change(remove(skill))).toMatchObject({ ok: false, text: expect.stringContaining("collect") });
    await tick(6 * MINUTE);
    expect(box.turns()).toHaveLength(1);
    await box.durable({ t: "finished", turn: "c:c1", outcome: { kind: "done" }, reply: "已取消早報，會繼續收集。", usage: null, at: now() });
    const sync = box.received.filter(f => f.t === "sync").at(-1)!;
    await box.send({ t: "synced", rev: sync.rev, ok: true, detail: null });
    await phone.send({ t: "send", bot: "brew-site", clientId: "c2", text: "現在整套回饋收集也不用了，保留以前的資料。" });
    expect(box.turns()[1]?.turn).toBe("c:c2");
    await box.durable({ t: "accepted", turn: "c:c2" });
    for (const item of [collect, skill, memory]) expect((await change(remove(item), "c:c2")).ok).toBe(true);
    const remaining = await info("brew-site");
    expect(remaining.items.map(i => i.kind)).toEqual(["profile"]);
    expect(remaining.runs).toEqual([]);
    expect(await list({ kind: "connector", key: "slack" }, "c:c2")).toMatchObject([{ key: "slack", body: { status: "connected" } }]);
    expect(remaining.history.filter(v => v.removed).map(v => v.key)).toEqual(["grouping", "feedback", "collect", "morning"]);
    expect(await storage("c:c2", { op: "get" })).toEqual(record);
    expect(await desk(env).bundleFor(legacyIdentity("brew-site"))).toMatchObject({ skills: [], instructions: "" });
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

  const pending = async () => (await rows("SELECT id FROM config_versions WHERE state = 'pending'")).map((r) => Number(r.id));

  it("moves a monitor without changing who can trigger it, its filters or its replies", async () => {
    await asked("以後改到另一個頻道，其他規則都一樣。");
    await connectSlack();
    const original = triage({ from: "allowed", filter: { thread: "no" }, reply: "thread" }, { conversation: "continue" });
    const saved = await owner(original, (await info("brew-site")).rev);
    const change = { op: "put", ifVersion: 1, item: { kind: "automation", key: "triage", body: { trigger: { place: "C2" } } } };
    expect((await bucky({ id: "move", tool: "change_setting", args: { change } })).ok).toBe(true);
    const after = await info("brew-site");
    expect(after.runs.map(r => r.id)).toEqual(["triage"]);
    const before = saved.items.find(i => i.kind === "automation")!;
    expect(after.items.find(i => i.kind === "automation")).toEqual({
      ...before, body: { ...before.body, trigger: { ...before.body.trigger, place: "C2" } },
    });
  });

  it("rejects a trigger in an inline package", async () => {
    await asked("make triage");
    await connectSlack();
    const change = { op: "put", item: { kind: "ability", key: "bugs", body: { package: { name: "Bugs", summary: "Triage", items: [{ ...triage().item, key: "bugs-triage" }] } } } };
    expect((await bucky({ id: "p", tool: "change_setting", args: { change } })).ok).toBe(false);
    expect(await pending()).toEqual([]);
    expect((await info("brew-site")).runs).toEqual([]);
  });

  it("creates a bot rule once without an Allow card and runs it on the next matching post", async () => {
    await asked("triage what people post in #bugs");
    await connectSlack();
    const create = () => bucky({ id: "1", tool: "change_setting", args: { change: triage() } });
    const answer = await create();
    expect(await create()).toEqual(answer);
    const settings = await info("brew-site");
    expect(settings.history).toMatchObject([{ key: "triage", author: "bot", rule: true }]);
    expect(answer).toEqual({ ok: true, text: `Done: Added rule "Triage" (change ${settings.history[0]!.id}). Its runs ask the owner before they send or change anything elsewhere. If the owner already asked for exactly that, save it again with acts: true.` });
    expect(await pending()).toEqual([]);
    expect(await cards()).toEqual([]);
    expect(settings.items).toContainEqual(expect.objectContaining({
      kind: "automation", key: "triage", body: expect.objectContaining({ trigger: expect.objectContaining({ from: "anyone", reply: "silent" }) }),
    }));
    const event = {
      id: "Ev1", bot: "brew-site" as BotId, connection: "slack", kind: "slack.message", place: "C1",
      actor: { id: "U2", name: "Ana", isOwner: false }, text: "Login failed", source: "Slack #bugs", fields: {}, reply: null, at: now(),
    } as const;
    expect((await desk(env).trigger([event, event])).map((e) => e.runs)).toEqual([1, 0]);
  });

  it("widens a rule in place and preserves silent monitoring until a reply is requested", async () => {
    await asked("include everyone's reports");
    await connectSlack();
    const save = (id: string, change: object) => bucky({ id, tool: "change_setting", args: { change } });
    const before = await save("personal", triage({ from: "owner" }));
    expect(before.ok).toBe(true);
    const post = {
      id: "Ev1", bot: "brew-site" as BotId, connection: "slack", kind: "slack.message", place: "C1",
      actor: { id: "U2", name: "Ana", isOwner: false }, text: "Login failed", source: "Slack #bugs", fields: {}, reply: null, at: now(),
    } as const;
    expect((await desk(env).trigger([post]))[0]?.runs).toBe(0);
    const change = triage({ place: null }, { prompt: "Record failures." });
    const answer = await save("everyone", change);
    expect(answer.text).toMatch(/^Done: Changed rule "Triage"/);
    expect(await save("everyone", change)).toEqual(answer);
    const settings = await info("brew-site");
    expect(settings.history.map((v) => v.key)).toEqual(["triage", "triage"]);
    expect(settings.runs.map((r) => r.id)).toEqual(["triage"]);
    expect(settings.items.find((i) => i.key === "triage")).toMatchObject({
      body: { prompt: "Record failures.", trigger: { from: "anyone", place: null, reply: "silent" } },
    });
    expect((await desk(env).trigger([{ ...post, id: "Ev2", place: "C2" }]))[0]?.runs).toBe(1);
    expect((await save("reply", triage({ reply: "thread" }))).ok).toBe(true);
    expect((await info("brew-site")).items.find((i) => i.key === "triage")).toMatchObject({ body: { trigger: { reply: "thread" } } });
    expect(await cards()).toEqual([]);
    expect(await pending()).toEqual([]);
  });

  it("restores a removed rule directly while rechecking its connector", async () => {
    await asked("restore the feedback monitor");
    await connectSlack();
    const edit = (id: string, change: object) => bucky({ id, tool: "change_setting", args: { change } });
    await edit("create", triage());
    await edit("remove", { op: "remove", kind: "automation", key: "triage" });
    const change = (await info("brew-site")).history[0]!.id;
    await desk(env).connectionChanged("brew-site", null, "slack");
    const restore = (id: string) => bucky({ id, tool: "undo_change", args: { change } });
    expect((await restore("missing")).text).toContain("no Slack connector");
    expect((await info("brew-site")).runs).toEqual([]);
    await connectSlack();
    expect((await restore("restore")).text).toMatch(/^Done: Undid a change/);
    expect((await info("brew-site")).runs.map((r) => r.id)).toEqual(["triage"]);
    expect(await cards()).toEqual([]);
    expect(await pending()).toEqual([]);
  });

  it("retires legacy proposals without enabling changes the owner never accepted", async () => {
    await asked("monitor my own posts");
    await connectSlack();
    await bucky({ id: "1", tool: "change_setting", args: { change: triage({ from: "owner" }) } });
    const [proposal] = await rows(
      "INSERT INTO config_versions(scope,kind,key,version,body,author,state,request,at) VALUES ('brew-site','automation','triage',-1,?,'bot','pending','old',1) RETURNING id",
      JSON.stringify(triage().item.body),
    );
    const card = { id: "v:" + proposal!.id, ability: "bucky", card: "change", state: "open", data: { version: proposal!.id, pending: true } };
    await rows("INSERT INTO chat_messages (bot, tab, role, text, card, card_id, at) VALUES ('brew-site', 'main:brew-site', 'card', '', ?, ?, 0)", JSON.stringify(card), card.id);
    await rows("DELETE FROM settings WHERE key = 'direct_rules'");
    await runInDurableObject(desk(env), (_, state) => {
      new Desk(state, env);
      new Desk(state, env);
    });
    expect(await pending()).toEqual([]);
    expect(await cards()).toMatchObject([{ card: { state: "closed", outcome: "Superseded" } }]);
    expect(await rows("SELECT json_extract(body, '$.trigger.from') AS sender FROM automations")).toEqual([{ sender: "owner" }]);
    expect(await desk(env).configure("brew-site", "old", triage(), "bot")).toHaveProperty("error");
    expect((await bucky({ id: "2", tool: "change_setting", args: { change: triage() } })).ok).toBe(true);
    expect(await rows("SELECT json_extract(body, '$.trigger.from') AS sender FROM automations")).toEqual([{ sender: "anyone" }]);
  });

  it("applies at once what keeps the rule the owner's, or narrows it, and refuses an event its connector does not send", async () => {
    await asked("only me, in #bugs");
    await connectSlack();
    const mine = await bucky({ id: "1", tool: "change_setting", args: { change: triage({ from: "owner" }) } });
    expect(mine.text).toMatch(/^Done: Added rule "Triage" \(change \d+\)\.$/);
    expect(await pending()).toEqual([]);
    expect(await cards()).toEqual([]);
    expect(await bucky({ id: "2", tool: "change_setting", args: { change: triage({ event: "mention" }) } })).toEqual({
      ok: false,
      text: 'Slack has no event "mention". Use one of: slack.mention, slack.message.',
    });
  });
});

describe("portable bot primitives", () => {
  it("asks for a built-in connection with a card, without rewriting streamed or final replies", async () => {
    const { box, phone, tab } = await asked("Connect Slack");
    const args = { id: "slack", provider: "slack", reason: "Watch feedback" };
    expect((await bucky({ id: "none", tool: "request_connector", args: { ...args, reason: "" } })).ok).toBe(false);
    const setup = await bucky({ id: "slack", tool: "request_connector", args });
    expect(setup.text).toContain("https://app.example.com/bots/brew-site/info?section=connections&slack");
    expect(setup.text).not.toMatch(/key|token/i);
    expect((await rows("SELECT card FROM chat_messages WHERE tab = ? AND role = 'card'", tab)).map((r) => JSON.parse(String(r.card)))).toMatchObject([
      { card: "connect", data: { id: "slack", title: "Connect Slack", reason: "Watch feedback" }, state: "open" },
    ]);
    expect((await info("brew-site")).connections).toEqual([]);
    const reply = "原生回覆\n".repeat(14000) + "[Connect](https://fly.io/dashboard/test/sprites/connectors/new?type=slack_bot&sprite=test)";
    await box.send({ t: "delta", turn: "c:c1", text: reply });
    await tick(0);
    await box.durable({ t: "finished", turn: "c:c1", outcome: { kind: "done" }, reply, usage: null, at: now() });
    expect(phone.frames.some((f) => f.t === "delta" && f.text === reply)).toBe(true);
    expect(phone.lines("brew-site")).toContainEqual(["bot", reply]);
  });

  it("keeps scripts in the skill and refuses machine-specific automation dependencies", async () => {
    await asked("Collect feedback");
    const change = (item: object) => bucky({ id: crypto.randomUUID(), tool: "change_setting", args: { change: { op: "put", item } } });
    for (const prompt of ["sprite-env connectors find slack", "python3 /home/sprite/.local/share/feedback/report.py"]) {
      expect((await change(morning({ prompt }).item)).ok).toBe(false);
    }
    const files = [{ path: "SKILL.md", text: "---\ndescription: Summarize feedback\n---\nUse bucky storage. Run scripts/report.py from this skill." }, { path: "scripts/report.py", text: "print('summary')" }];
    expect((await change({ kind: "skill", key: "feedback", body: { files } })).ok).toBe(true);
    expect((await info("brew-site")).items.find((item) => item.kind === "skill")).toMatchObject({ body: { files } });
  });

  it("reuses a host grant for an unfamiliar API without exposing the key to the bot", async () => {
    const { phone } = await asked("Show my orders, then tag order 7 as paid.");
    const definition = { host: "orders.example.com", auth: "bearer" };
    const args = { id: "orders", provider: "api", reason: "Read and update orders.", definition };
    const ask = (id: string) => bucky({ id: crypto.randomUUID(), tool: "request_connector", args: { ...args, id } });
    const use = (input: object) => bucky({ id: crypto.randomUUID(), tool: "call_connector", args: { id: args.id, operation: "request", input } });
    const edit = (body: unknown) => call("/v1/client/bots/brew-site/connectors/orders", { session: "cs_phone", method: "POST", body: JSON.stringify(body) });
    const read = { method: "GET", path: "/orders" };
    expect((await ask("orders")).text).toContain("section=connections&review=orders");
    expect((await ask("new-order")).text).toContain('a card in this chat to connect "orders"');
    expect((await inbox("?filter=actions")).items).toMatchObject([{ kind: "connection" }]);
    expect((await use(read)).ok).toBe(false);
    const grant = { op: "connect", provider: "api", definition, operations: ["request"], secret: "test-private-order-key" };
    for (const change of [{ host: "different.example.com" }, { auth: "x-api-key" }]) {
      expect((await edit({ ...grant, definition: { ...definition, ...change } })).status).toBe(400);
    }
    const approved = await edit(grant);
    expect(approved.ok).toBe(true);
    expect((await inbox()).items).toEqual([]);
    expect(await approved.text()).not.toContain(grant.secret);
    expect(JSON.parse((await use(read)).text)).toMatchObject({ account: "owner", bot: "brew-site", id: "orders", operation: "request", input: read });
    const other = await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app", caps: ["config"] });
    await phone.send({ t: "send", bot: "seo", clientId: "orders", text: "Read my orders" });
    await other.durable({ t: "accepted", turn: "c:orders" });
    const otherCall = { turn: "c:orders", id: "lookup", tool: "call_connector" as const, args: { id: "orders", operation: "request", input: read } };
    expect((await bucky(otherCall, "bot-seo")).ok).toBe(false);
    expect((await info("seo")).connections).toEqual([]);
    const write = { method: "PATCH", path: "/orders/7", body: { tag: "paid" } };
    expect(JSON.parse((await use(write)).text)).toMatchObject({ id: "orders", input: write });
    expect(JSON.parse((await ask("paid-orders")).text)).toMatchObject({ key: "orders", body: { ...definition, status: "connected", use: "call_connector" } });
    expect((await info("brew-site")).connections).toHaveLength(1);
    await edit({ op: "toggle", enabled: false });
    expect((await use(write)).ok).toBe(false);
    expect(JSON.parse((await ask("orders-again")).text)).toMatchObject({ key: "orders", body: { status: "paused" } });
    expect((await edit({ ...grant, secret: "replacement-private-key" })).ok).toBe(true);
    expect((await use(write)).ok).toBe(false);
    await edit({ op: "toggle", enabled: true });
    expect((await use(write)).ok).toBe(true);
    await edit({ op: "remove" });
    expect((await use(read)).ok).toBe(false);
    expect(JSON.stringify(await rows("SELECT * FROM chat_messages"))).not.toContain(grant.secret);
  });

  it("keeps the original credential live during review and lets the owner approve, rotate and revoke just the added key", async () => {
    await asked("Read orders and issue a refund.");
    const definition = { host: "orders.example.com", auth: "x-api-key" };
    const args = { id: "orders", provider: "api", reason: "Read orders", definition };
    const ask = (extra: object = {}) => bucky({ id: crypto.randomUUID(), tool: "request_connector", args: { ...args, ...extra } });
    const edit = (body: object) => call("/v1/client/bots/brew-site/connectors/orders", { session: "cs_phone", method: "POST", body: JSON.stringify(body) });
    const connection = async () => (await info("brew-site")).connections![0]!;
    const use = (credentials?: string[]) => bucky({
      id: crypto.randomUUID(), tool: "call_connector", args: { id: args.id, operation: "request", input: { method: "GET", path: "/orders", credentials } },
    });
    const first = { op: "connect", provider: "api", definition, operations: ["request"], secret: "original-key" };
    const extra = { key: "refunds", header: "X-Refund-Secret" };
    const request = { definition: { host: definition.host, auth: "headers", fields: [extra] }, reason: "Issue refunds" };
    expect((await ask()).ok).toBe(true);
    expect((await edit(first)).ok).toBe(true);
    expect((await ask({ definition: { ...definition, host: "other.example.com" } })).ok).toBe(false);
    expect((await ask(request)).text).toContain("review=orders");
    const expansion = (await connection()).expansion!;
    expect(expansion.definition.extra).toEqual([{ ...extra, reason: request.reason }]);
    expect((await use()).ok).toBe(true);
    expect((await use(["refunds"])).ok).toBe(false);
    expect((await ask({ definition: { ...definition, auth: "basic" } })).ok).toBe(false);
    const listed = JSON.parse((await ask()).text);
    expect(listed.body).toMatchObject({ status: "connected", awaitingApproval: ["refunds"], defaults: ["api-key"] });
    expect((await edit({ op: "decline", definition, expansion })).ok).toBe(true);
    expect((await connection()).expansion).toBeUndefined();
    expect((await use()).ok).toBe(true);
    const approve = { op: "approve", definition, expansion, secret: { refunds: "additional-key" } };
    expect((await edit(approve)).status).toBe(409);
    expect((await ask(request)).ok).toBe(true);
    expect((await edit({ ...approve, secret: { ...approve.secret, "api-key": "override" } })).status).toBe(400);
    expect((await edit({ ...approve, expansion: { ...expansion, reason: "changed" } })).status).toBe(409);
    expect((await edit({ op: "toggle", enabled: false })).ok).toBe(true);
    const response = await edit(approve);
    expect(response.ok).toBe(true);
    expect(await response.text()).not.toContain("additional-key");
    expect((await use(["refunds"])).ok).toBe(false);
    expect((await edit({ op: "toggle", enabled: true })).ok).toBe(true);
    expect((await use(["api-key", "refunds"])).ok).toBe(true);
    expect((await edit({ ...first, definition: expansion.definition, secret: { refunds: "rotated-key" } })).ok).toBe(true);
    expect((await edit({ op: "revoke", definition: expansion.definition, key: "refunds" })).ok).toBe(true);
    expect((await use(["refunds"])).ok).toBe(false);
    expect((await use()).ok).toBe(true);
    expect((await ask({ id: "sandbox", separate: true })).ok).toBe(true);
    expect((await ask({ id: "unknown" })).text).toContain("Multiple connections");
    expect((await info("brew-site")).connections).toHaveLength(2);
    const data = JSON.stringify(await rows("SELECT * FROM connections"));
    for (const value of ["original-key", "additional-key", "rotated-key"]) expect(data).not.toContain(value);
  });

  it("requires an exact grant for a new destination and operations before allowing access", async () => {
    await asked("Check open issues");
    const definition = { host: "api.example.com", auth: "bearer", routes: { issues: { method: "GET", path: "/issues", inputs: {}, fields: ["id"] } } };
    const args = { id: "issues", provider: "custom", operations: ["issues"], reason: "Check open issues", definition };
    const request = () => bucky({ id: "new", tool: "request_connector", args });
    const edit = (body: unknown) => call("/v1/client/bots/brew-site/connectors/issues", { session: "cs_phone", method: "POST", body: JSON.stringify(body) });
    const use = () => bucky({ id: "read", tool: "call_connector", args: { id: "issues", operation: "issues" } });
    expect((await request()).text).toContain("info?section=connections&review=issues");
    expect((await use()).ok).toBe(false);
    const grant = { ...args, op: "connect", secret: "isolated-demo-token" };
    for (const wrong of [undefined, { ...definition, host: "other.example.com" }, { ...definition, routes: { issues: { ...definition.routes.issues, method: "POST" } } }]) {
      expect((await edit({ ...grant, definition: wrong })).status).toBe(400);
    }
    expect((await edit(grant)).status).toBe(200);
    expect((await use()).ok).toBe(true);
    expect((await request()).ok).toBe(false);
    expect((await edit({ op: "remove" })).status).toBe(200);
    expect((await use()).ok).toBe(false);
    expect(JSON.stringify(await rows("SELECT * FROM chat_messages"))).not.toContain(grant.secret);
  });

  it("keeps records in the Desk across box replacement, scopes by active bot and checks versions", async () => {
    const { box, phone } = await asked("Save feedback");
    const key = "feedback/2026-12-18/E123";
    const data = (args: object, id: string = crypto.randomUUID(), turn = "c:c1", token = "bot-brew") => bucky({ id, turn, tool: "storage", args }, token);
    const get = { op: "get", key };
    const put = { op: "put", key, version: null, value: { user: "U1", report: "Login failed" } };
    expect(JSON.parse((await data(get)).text)).toEqual({ key, version: null });
    const saved = await data(put, "save");
    expect(saved.ok).toBe(true);
    expect(await data(put, "save")).toEqual(saved);
    expect((await data(put)).ok).toBe(false);
    expect((await data({ ...put, key: "feedback/long", value: "大".repeat(6000) })).ok).toBe(false);
    expect((await data({ ...get, bot: "other" })).ok).toBe(false);
    expect(JSON.stringify(await info("brew-site"))).not.toContain(put.value.report);
    await box.durable({ t: "finished", turn: "c:c1", outcome: { kind: "done" }, reply: "Saved", usage: null, at: now() });
    expect((await data(get)).ok).toBe(false);
    const next = await Box.connect("bot-brew", { caps: ["config"] });
    await phone.send({ t: "send", bot: "brew-site", clientId: "c2", text: "Show feedback" });
    await next.durable({ t: "accepted", turn: "c:c2" });
    await next.durable({ t: "started", turn: "c:c2", session: next.turns()[0]!.session.id, at: now() });
    expect(await data(get, "get", "c:c2")).toEqual(saved);
    const version = JSON.parse(saved.text).version;
    const updated = await data({ ...put, version, value: { resolved: true } }, "update", "c:c2");
    expect(updated.ok).toBe(true);
    expect((await data({ op: "delete", key, version }, "old", "c:c2")).ok).toBe(false);
    const other = await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app", caps: ["config"] });
    await phone.send({ t: "send", bot: "seo", clientId: "c3", text: "Show records" });
    await other.durable({ t: "accepted", turn: "c:c3" });
    expect((await data(get, "get", "c:c2", "bot-seo")).ok).toBe(false);
    expect(JSON.parse((await data(get, "get", "c:c3", "bot-seo")).text)).toEqual({ key, version: null });
    expect((await data({ op: "delete", key, version: JSON.parse(updated.text).version }, "delete", "c:c2")).ok).toBe(true);
    expect(JSON.parse((await data(get, "last", "c:c2")).text)).toEqual({ key, version: null });
  });

  it("paginates records under the requested prefix only", async () => {
    await asked("Report feedback");
    await runInDurableObject(desk(env), (_, state) => {
      for (let i = 100; i <= 150; i++) state.storage.sql.exec("INSERT INTO bot_storage(bot,key,value,version) VALUES ('brew-site', ?, '{}', '1')", "feedback/" + i);
      state.storage.sql.exec("INSERT INTO bot_storage(bot,key,value,version) VALUES ('brew-site', 'ledger/1', '{}', '1')");
    });
    const page = async (after?: string) => JSON.parse((await bucky({ id: "list", tool: "storage", args: { op: "list", prefix: "feedback/", after } })).text);
    const first = await page();
    expect(first.items).toHaveLength(50);
    expect(first.next).toBe("feedback/149");
    expect(await page(first.next)).toEqual({ items: [{ key: "feedback/150", version: "1", value: {} }], next: null });
  });
});
describe("context discovery", () => {
  const tool = (args: object, token = "bot-brew", turn: string | null = "c:c1") =>
    bucky({ id: crypto.randomUUID(), tool: "search_context", turn, args }, token);
  const matches = async (query: string, kind: string) => {
    const result = await tool({ query, kind });
    expect(result.ok).toBe(true);
    return JSON.parse(result.text).matches;
  };
  const save = async (item: object, scope = "brew-site") => {
    const body = { request: crypto.randomUUID(), base: (await info(scope)).rev, change: { op: "put", item } };
    const res = await call(infoPath(scope), { session: "cs_phone", method: "POST", body: JSON.stringify(body) });
    expect(res.status).toBe(200);
  };
  const skill = (description: string, enabled = true, extra = "") => ({
    kind: "skill", key: "recap", body: { enabled, files: [
      { path: "SKILL.md", text: `---\ndescription: ${description}\n${extra}---\nStart here` },
      { path: "notes.md", text: "x".repeat(1400) + " 申報截止日 " + "y".repeat(1400) },
    ] },
  });

  const harness = async () => {
    const { box } = await asked("Check the reporting deadline");
    const { turn, session } = box.turns()[0]!;
    return async (name: string, args: object) => {
      const message = { jsonrpc: "2.0", id: crypto.randomUUID(), method: "tools/call", params: { name, arguments: args } };
      const answer = await buckyAnswer(message, session.id, id => id === session.id ? turn : null, request =>
        forward(new URL("wss://app.example.com/v1/box/connect"), "bot-brew", request, (input, init) => exports.default.fetch(input, init)));
      const { result } = answer as { result: { isError?: boolean; content: [{ text: string }] } };
      expect(result.isError, result.content[0].text).not.toBe(true);
      return JSON.parse(result.content[0].text);
    };
  };

  it("runs a scoped, paged storage report through execute with no provider or network capability", async () => {
    const invoke = await harness();
    const guide = await invoke("search_context", { query: "batch_read" });
    expect(guide).toMatchObject({ tool: "batch_read", call: "execute", inputSchema: { required: ["source"] } });
    const byTopic = await invoke("search_context", { query: "batch_read storage", kind: "tool" });
    expect(byTopic.inputSchema.properties.code.description).toContain("rows =>");
    const put = (key: string, value: number) => invoke("execute", { tool: "storage", args: { op: "put", key, value, version: null } });
    for (let i = 1; i <= 51; i++) await put("receipts/" + i, i);
    await put("other/1", 5000);
    const code = "async rows => ({sum:rows.reduce((n,r)=>n+r.value,0), gateway:typeof gmail, network:await fetch('https://example.invalid').then(()=>true,()=>false)})";
    const answer = await invoke(guide.call, { tool: guide.tool, args: { source: "storage", prefix: "receipts/", code } });
    expect(answer).toEqual({ result: { sum: 1326, gateway: "undefined", network: false }, rows: 51, pages: 2, next: null });
  });

  it("runs only current auto-invocable skill files and never falls through a paused override", async () => {
    const invoke = await harness();
    const report = (n: number, enabled = true, extra = "") => {
      const item = skill("Receipt count", enabled, extra);
      item.body.files.push({ path: "scripts/count.js", text: "rows => rows.length + " + n });
      return item;
    };
    const args = { source: "storage", prefix: "receipts/", skill: "recap", file: "scripts/count.js" };
    const read = () => invoke("execute", { tool: "batch_read", args });
    const denied = () => bucky({ id: "report", tool: "batch_read", args });
    await save(report(1), "*");
    expect(await read()).toMatchObject({ rows: 0, result: 1 });
    await save(report(2));
    expect(await read()).toMatchObject({ result: 2 });
    await save(report(3, false));
    expect((await denied()).ok).toBe(false);
    await save(report(4, true, "disable-model-invocation: true\n"));
    expect((await denied()).ok).toBe(false);
  });

  it("rejects unscoped, mixed or invalid programs and never silently converts a bad total to null", async () => {
    await asked("Read receipts");
    const valid = { source: "storage", prefix: "receipts/", code: "rows => rows.length" };
    const attempt = (args: object, turn: string | null = "c:c1") => bucky({ id: crypto.randomUUID(), tool: "batch_read", args, turn });
    expect((await attempt(valid, null)).ok).toBe(false);
    for (const extra of [
      { prefix: "" }, { after: null }, { after: "other/1" }, { id: "mail" }, { bot: "other" },
      { skill: "recap" }, { code: "x".repeat(16001) }, { code: "rows => 0 / 0" },
      { code: "rows => 'x'.repeat(12001)" }, { code: "rows => {" },
    ]) expect((await attempt({ ...valid, ...extra })).ok).toBe(false);
  });

  it("continues a capped report from the exact last key, only for this bot", async () => {
    const invoke = await harness();
    await runInDurableObject(desk(env), (_, state) => {
      state.storage.sql.exec(`INSERT INTO bot_storage(bot,key,value,version)
        WITH RECURSIVE numbers(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM numbers WHERE i<1601)
        SELECT 'brew-site', printf('sales/%04d', i), CAST(i AS TEXT), '1' FROM numbers`);
      state.storage.sql.exec("INSERT INTO bot_storage(bot,key,value,version) VALUES ('seo','sales/0000','1000000','1')");
    });
    const report = (after?: string) => invoke("execute", { tool: "batch_read", args: {
      source: "storage", prefix: "sales/", after, code: "rows => rows.reduce((n,r)=>n+r.value,0)",
    } });
    const chunk = await report();
    expect(chunk).toEqual({ rows: 1600, pages: 32, next: "sales/1600", result: 1280800 });
    expect(await report(chunk.next)).toEqual({ rows: 1, pages: 1, next: null, result: 1601 });
  });

  it("uses a single approved connector inside a real isolate and rejects writes even when caught", async () => {
    const invoke = await harness();
    const definition = { host: "orders.example.com", auth: "bearer" };
    const request = { id: "orders", provider: "api", reason: "Monitor orders.", definition };
    const ask = await bucky({ id: "new", tool: "request_connector", args: request });
    expect(ask.ok).toBe(true);
    const args = { source: "connector", id: "orders", code: `async read => {
      const get = async path => (await read("request", { method: "GET", path })).data.input.path;
      const base = await get("/orders");
      return Promise.all([7, 8].map(id => get(base + "/" + id)));
    }` };
    const read = (code: string) => bucky({ id: "r", tool: "batch_read", args: { ...args, code } });
    expect((await read(args.code)).ok).toBe(false);
    const edit = (body: object) => call("/v1/client/bots/brew-site/connectors/orders", { session: "cs_phone", method: "POST", body: JSON.stringify(body) });
    expect((await edit({ op: "connect", provider: "api", definition, operations: ["request"], secret: "test-private-order-key" })).ok).toBe(true);
    const [connection] = await invoke("list_settings", { kind: "connector", key: "orders" });
    expect(connection.body.batch).toContain("response.data");
    const answer = await invoke("execute", { tool: "batch_read", args });
    expect(answer).toEqual({ result: ["/orders/7", "/orders/8"], calls: 3 });
    const badField = 'async read => Number((await read("request",{method:"GET",path:"/orders/7"})).amount)';
    expect(await read(badField)).toMatchObject({ ok: false, text: expect.stringContaining("response.data") });
    const caught = 'async read => {try{await read("request",{method:"PATCH",path:"/orders/7"})}catch{} return "ok"}';
    expect(await read(caught)).toMatchObject({ ok: false, text: expect.stringContaining("GET") });
    expect((await edit({ op: "toggle", enabled: false })).ok).toBe(true);
    expect((await read(args.code)).ok).toBe(false);
  });

  it("resolves Gateway paths through MCP only on an active turn and returns the current schema", async () => {
    const invoke = await harness();
    const args = { query: "gmail.gmailSearch", kind: "operation" };
    expect((await tool(args, "bot-brew", null)).ok).toBe(false);
    const answer = await invoke("search_context", args);
    expect(answer).toMatchObject({ mode: "exact", matches: [{ key: "gmail-search", pricing: "free", inputSchema: { properties: { q: { description: "Gmail query" } } } }] });
    expect(await invoke("list_settings", { kind: "operation", key: "gmail-search" })).toEqual(answer.matches);
  });

  it("discovers the deferred storage schema and writes and reads a record through execute", async () => {
    const invoke = await harness();
    const guide = await invoke("search_context", { query: "storage" });
    expect(guide).toMatchObject({ tool: "storage", call: "execute", inputSchema: { required: ["op"] } });
    const key = "shelf/7";
    await invoke(guide.call, { tool: guide.tool, args: { op: "put", key, version: null, value: { code: "RED27" } } });
    expect(await invoke(guide.call, { tool: guide.tool, args: { op: "get", key } })).toMatchObject({ key, value: { code: "RED27" } });
  });

  it("discovers and reads a saved skill through the same MCP calls as a running harness", async () => {
    const invoke = await harness();
    await save(skill("File reports"));
    const found = await invoke("search_context", { query: "申報截止日", kind: "skill" });
    expect(found.matches).toEqual([{ kind: "skill", key: "recap", title: "File reports", excerpt: expect.stringContaining("申報截止日") }]);
    expect(found.matches[0].excerpt.length).toBeLessThanOrEqual(1200);
    const { kind, key } = found.matches[0];
    expect((await invoke("list_settings", { kind, key }))[0].body.files[1].text).toContain("申報截止日");
  });

  it("finds live owner and agent changes, with scoped details, Undo and no stale revisions", async () => {
    await asked("Remember our time zone");
    const memory = (text: string) => ({ kind: "memory", key: "where", body: { title: "Time zone", text } });
    const response = await forward(new URL("wss://app.example.com"), "bot-brew", {
      turn: "c:c1", tool: "change_setting", id: "remember",
      args: { change: { op: "put", item: memory("Taipei"), ifVersion: null } },
    }, (input, init) => exports.default.fetch(input, init));
    expect(response.ok).toBe(true);
    expect(await matches("Taipei", "memory")).toMatchObject([{ key: "where", excerpt: "Taipei" }]);
    await save(memory("Paris"));
    expect(await matches("Taipei", "memory")).toEqual([]);
    const removed = await owner({ op: "remove", kind: "memory", key: "where" }, (await info("brew-site")).rev);
    expect(await matches("Paris", "memory")).toEqual([]);
    await owner({ op: "undo", id: removed.history[0]!.id }, removed.rev);
    expect(await matches("Paris", "memory")).toMatchObject([{ key: "where", excerpt: "Paris" }]);
    await save(morning().item);
    expect(await matches("inbox", "automation")).toMatchObject([{ key: "morning" }]);
    await save(morning({ enabled: false }).item);
    expect(await matches("inbox", "automation")).toEqual([]);
    const summary = JSON.parse((await bucky({ id: "read", tool: "list_settings", args: { summary: true } })).text);
    expect(summary).toContainEqual({ kind: "automation", key: "morning", title: "Morning brief", paused: true });
    expect(JSON.stringify(summary)).not.toContain("Summarize the inbox");
    await save({ kind: "ability", key: "coding", body: {} });
    expect(await matches("repositories", "ability")).toMatchObject([{ key: "coding" }]);
    await save({ kind: "ability", key: "coding", body: { enabled: false } });
    expect(await matches("coding", "ability")).toEqual([]);
  });

  it("searches enabled shared skill files but never auto-selects manual, hidden or shadowed content", async () => {
    await asked("List reports");
    await save(skill("Company report"), "*");
    const detail = async () => JSON.parse((await bucky({ id: "detail", tool: "list_settings", args: { kind: "skill", key: "recap" } })).text);
    expect(await matches("申報截止日", "skill")).toMatchObject([{ key: "recap", title: "Shared: Company report" }]);
    expect(await detail()).toMatchObject([{ shared: true, body: { files: skill("Company report").body.files } }]);
    await save(skill("Local report"));
    expect(await matches("recap", "skill")).toMatchObject([{ key: "recap", title: "Local report" }]);
    await save(skill("Paused", false));
    expect(await matches("recap", "skill")).toEqual([]);
    await save(skill("Manual", true, "disable-model-invocation: true\n"));
    expect(await matches("recap", "skill")).toEqual([]);
    await owner({ op: "remove", kind: "skill", key: "recap" }, (await info("brew-site")).rev);
    expect(await matches("recap", "skill")).toMatchObject([{ key: "recap", title: "Shared: Company report" }]);
  });

  it("distinguishes connector availability from access and never exposes canAsk or a stale grant", async () => {
    await asked("Connect Slack");
    expect(await matches("slack", "connector")).toMatchObject([{ key: "slack", title: "Slack (not_connected)" }]);
    await desk(env).connectionChanged("brew-site", { id: "slack", provider: "slack", label: "Design team" }, "slack");
    await desk(env).setCanAsk("brew-site", "slack", [{ id: "U1", name: "PrivatePerson" }]);
    expect(await matches("slack", "connector")).toMatchObject([{ key: "slack", title: "Design team (connected)" }]);
    expect((await tool({ query: "slack" })).text).not.toContain("PrivatePerson");
    await desk(env).connectorEdited("brew-site", "slack", "toggle", false);
    expect(await matches("slack", "connector")).toMatchObject([{ key: "slack", title: "Design team (paused)" }]);
    await desk(env).connectionChanged("brew-site", null, "slack");
    expect(await matches("slack", "connector")).toMatchObject([{ key: "slack", title: "Slack (not_connected)" }]);
  });

  it("requires a turn of the same bot, limits input, and looks up storage separately", async () => {
    await asked("Recall records");
    await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app" });
    expect((await tool({ query: "x" }, "bot-seo")).ok).toBe(false);
    expect((await tool({ query: "x" }, "bot-brew", null)).ok).toBe(false);
    for (const args of [{}, { query: " " }, { query: "test", limit: 11 }, { query: "x", bot: "seo" }, { query: "x", kind: "secret" }]) {
      expect((await tool(args)).ok).toBe(false);
    }
    const write = async (args: object) => JSON.parse((await bucky({ id: crypto.randomUUID(), tool: "storage", args: { key: "reports/1", ...args } })).text);
    const { version } = await write({ op: "put", value: { name: "Xylograph" }, version: null });
    expect((await tool({ query: "Xylograph" })).text).not.toContain("reports/1");
    expect(await matches("Xylograph", "storage")).toMatchObject([{ key: "reports/1" }]);
    await write({ op: "delete", version });
    expect(await matches("Xylograph", "storage")).toEqual([]);
    expect(JSON.parse((await tool({ query: "change_setting" })).text).guide).toContain("channel_name");
    const guide = JSON.parse((await tool({ query: "change_setting.memory" })).text);
    expect(guide.tool).toBe("change_setting");
    expect(guide.guide).toContain("durable fact");
    expect(guide.guide).not.toContain("channel_name");
    expect((await tool({ query: "slack", limit: 1 })).text.length).toBeLessThan(800);
  });

  it("keeps reference facts searchable through edits, promotion to standing memory and Undo", async () => {
    await asked("Remember the workshop room");
    const instructions = async (progressive = true) => {
      const headers = { authorization: "Bearer bot-brew", ...(progressive && { "x-bucky-context": "search" }) };
      return (await (await call("/v1/box/config", { origin: null, headers })).json<{ instructions: string }>()).instructions;
    };
    const item = { kind: "memory", key: "workshop" };
    const write = (body: object, ifVersion: number | null) => bucky({
      id: crypto.randomUUID(), tool: "change_setting", args: { change: { op: "put", item: { ...item, body }, ifVersion } },
    });
    const text = "Details ".repeat(100) + "D37";
    expect((await write({ title: "Workshop", text, recall: "search" }, null)).ok).toBe(true);
    await save({ kind: "memory", key: "signature", body: { title: "Signature", text: "LIME-47" } });
    const modern = await instructions();
    expect(modern).toContain("search_context (kind memory)");
    expect(modern).toContain("Workshop");
    expect(modern).toContain("LIME-47");
    expect(modern).not.toContain("D37");
    expect(await instructions(false)).toContain(text);
    expect(await matches("workshop", "memory")).toMatchObject([{ key: "workshop", excerpt: text }]);
    expect((await write({ text: "D38" }, 1)).ok).toBe(true);
    expect(await instructions()).not.toContain("D38");
    expect(await matches("workshop", "memory")).toMatchObject([{ key: "workshop", excerpt: "D38" }]);
    expect((await write({ recall: "always" }, 2)).ok).toBe(true);
    expect(await instructions()).toContain("D38");
    const saved = await info("brew-site");
    await owner({ op: "undo", id: saved.history[0]!.id }, saved.rev);
    expect(await instructions()).not.toContain("D38");
    expect(await matches("workshop", "memory")).toMatchObject([{ key: "workshop", excerpt: "D38" }]);
  });

  it("checks all settings before an edit with versions, dependencies and full details for the requested kind", async () => {
    await asked("Move the paused brief");
    await save({ kind: "memory", key: "style", body: { title: "Sign off", text: "LIME-47" } });
    await save(skill("Reporting procedure"), "*");
    const dependsOn = [{ kind: "memory", key: "style" }];
    await owner({ ...morning({ enabled: false }), dependsOn }, (await info("brew-site")).rev);
    const list = (args: object) => bucky({ id: crypto.randomUUID(), tool: "list_settings", args });
    const focused = JSON.parse((await list({ focus: "automation" })).text);
    const [routine] = JSON.parse((await list({ kind: "automation", key: "morning" })).text);
    expect(routine).toMatchObject({ version: 1, dependsOn, body: { enabled: false } });
    expect(focused).toContainEqual(routine);
    expect(focused).toContainEqual({ kind: "memory", key: "style", title: "Sign off" });
    expect(focused).toContainEqual({ kind: "skill", key: "recap", title: "Reporting procedure", shared: true });
    expect(focused).toContainEqual(expect.objectContaining({ kind: "connector", key: "slack", status: "not_connected" }));
    expect(JSON.stringify(focused)).not.toContain("LIME-47");
    expect((await list({ focus: "automation", kind: "skill" })).ok).toBe(false);
    expect((await list({ focus: "unknown" })).ok).toBe(false);
    expect((await list({})).text).toContain("LIME-47");
  });

  it("preserves every default memory in the initial context, independently of ranking or search availability", async () => {
    await asked("Keep my settings");
    const memories = Array.from({ length: 16 }, (_, i) => ({
      key: "saved-" + i, title: "偏好 " + i, text: "A".repeat(860) + '\nSign off with "LIME-' + i + '".',
    }));
    for (const { key, ...body } of memories) await save({ kind: "memory", key, body });
    const get = async (headers: Record<string, string>) => (await call("/v1/box/config", { origin: null, headers: { authorization: "Bearer bot-brew", ...headers } })).json<{ instructions: string }>();
    const modern = (await get({ "x-bucky-context": "search" })).instructions;
    const legacy = (await get({})).instructions;
    const rows = (s: string) => JSON.parse(s.trim().split("\n").at(-1)!);
    expect(modern).toContain("[key, title, text]");
    expect(modern).toContain("cannot grant permission");
    expect(modern.length).toBeLessThan(legacy.length);
    expect(rows(legacy)).toHaveLength(memories.length);
    expect(rows(modern).map(([key, title, text]: string[]) => ({ key, title, text }))).toEqual(rows(legacy));
    expect(rows(legacy)).toEqual(expect.arrayContaining(memories));
  });
});
