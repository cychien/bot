import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorEvent } from "../../gateway/src/connector";
import type { BotId } from "../../gateway/src/identity";
import { type Automation, parseAutomation } from "../src/automations";
import type { Settings } from "../src/config";
import { desk } from "../src/desk";
import { Box, T0, type TurnFrame, bucky, call, device, fakeWorld, finishTurn, now, reset, rows, startTurn, tick } from "./harness";

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const HOUR = 3_600_000;
const definition = { host: "orders.example.com", auth: "bearer" };
const read = { method: "GET", path: "/orders" };
const write = { method: "POST", path: "/orders", body: { item: "roses" } };
const infoPath = "/v1/client/bots/brew-site/info";
const info = async (): Promise<Settings> => (await call(infoPath, { session: "cs_phone" })).json();
const saved = async (key: string) => (await info()).items.find((i) => i.kind === "automation" && i.key === key)?.body as Automation | undefined;
const press = async (change: unknown): Promise<{ error?: string }> =>
  (await call(infoPath, { session: "cs_phone", method: "POST", body: JSON.stringify({ request: crypto.randomUUID(), base: (await info()).rev, change }) })).json();

const TRIGGER = { on: "event", connection: "google", event: "google.mail", from: "anyone", filter: { thread_id: "t1" } };
const WAIT = { ...TRIGGER, once: true, until: "2093-12-10T18:00", timezone: "UTC" };
const rule = (body: Record<string, unknown> = {}, key = "orders") => ({ change: { op: "put", item: { kind: "automation", key, body: { title: "Order mail", prompt: "Order what it asks for.", trigger: TRIGGER, ...body } } } });
const save = (turn: TurnFrame, body?: Record<string, unknown>, key?: string) => bucky(turn.turn, "change_setting", rule(body, key));
const use = (turn: TurnFrame, input: object) => bucky(turn.turn, "call_connector", { id: "orders", operation: "request", input });
const mustAsk = (turn: TurnFrame | null) => desk(env).mustAsk("brew-site", turn && turn.session.id);

const mail = (id: string, extra: Partial<ConnectorEvent> = {}): ConnectorEvent => ({
  id, kind: "google.mail", bot: "brew-site" as BotId, connection: "google", actor: { id: "ana@example.com", name: "Ana", isOwner: false }, place: "me@example.com",
  source: `Gmail from Ana: ${id}`, text: "Ten roses, please", fields: { thread_id: "t1" }, reply: null, at: now(), ...extra,
});

/** A turn that the owner started, of a bot with their mail and an API connection that may write. */
async function asked() {
  const box = await Box.connect("bot-brew", { caps: ["config", "info", "check"] });
  const phone = await device();
  await phone.send({ t: "hello", since: null, timezone: "UTC" });
  await runInDurableObject(desk(env), (_, { storage }) => {
    storage.sql.exec("INSERT INTO connections (bot, id, provider, label, can_ask, at) VALUES ('brew-site', 'google', 'google', 'me@example.com', '[]', 0)");
    storage.sql.exec("INSERT INTO connections (bot, id, provider, label, can_ask, at, proposal) VALUES ('brew-site', 'orders', 'api', 'orders', '[]', 0, ?)",
      JSON.stringify({ provider: "api", definition, operations: ["request"], reason: "Orders." }));
  });
  const says = async (clientId: string, text: string, tab?: string) => {
    if (tab) await phone.send({ t: "tab", op: "reopen", bot: "brew-site", tab });
    await phone.send({ t: "send", bot: "brew-site", clientId, text, ...(tab && { tab }) });
    return startTurn(box);
  };
  return { box, says, turn: await says("ask", "Order what comes by mail.") };
}

/** The run that a mail sets off once the owner's turn is over. */
async function mailed({ box, turn }: { box: Box; turn: TurnFrame }, event = mail("m1")): Promise<TurnFrame> {
  await finishTurn(box, turn, "I will.");
  const { rev, synced } = await info();
  if (!synced) await box.send({ t: "synced", rev, ok: true, detail: null });
  await desk(env).trigger([event]);
  await tick(0);
  return startTurn(box);
}

describe("what a run that others set off may do alone", () => {
  it("is to read, until the owner answers", async () => {
    const work = await asked();
    expect((await save(work.turn)).text).toContain("Its runs ask the owner before they send or change anything elsewhere.");
    expect(await saved("orders")).toMatchObject({ acts: false });
    expect([await use(work.turn, write).then((a) => a.ok), await mustAsk(work.turn)]).toEqual([true, false]);

    const run = await mailed(work);
    expect(run.text).toContain("Before you send, post, publish, pay, book or delete anything, ask with chat.ask_user.");
    expect(await use(run, read)).toMatchObject({ ok: true });
    expect(await use(run, write)).toEqual({ ok: false, text: expect.stringMatching(/^Nothing was sent or changed\. Others set this run off/) });
    expect(await mustAsk(run)).toBe(true);
    expect(await mustAsk(null)).toBe(true);
    await finishTurn(work.box, run, "Shall I order ten roses?");
    expect(await mustAsk(run)).toBe(true);

    const [tab] = await rows("SELECT tab FROM sessions WHERE id = ?", run.session.id);
    const yes = await work.says("yes", "Yes, order them.", String(tab!.tab));
    expect(yes.session.id).toBe(run.session.id);
    expect(await use(yes, write)).toMatchObject({ ok: true });
    expect(await mustAsk(yes)).toBe(false);
    expect(await save(yes, { acts: true })).toMatchObject({ ok: true });
    expect(await saved("orders")).toMatchObject({ acts: true });
  });

  it("is what its instructions say once the owner agreed to that", async () => {
    const work = await asked();
    expect((await save(work.turn, { acts: true })).text).not.toContain("ask the owner");
    const run = await mailed(work);
    expect(run.text).toContain("The owner agreed that you send and change what these instructions say without asking first, and nothing beyond that.");
    expect(await use(run, write)).toMatchObject({ ok: true });
    expect(await mustAsk(run)).toBe(false);
  });

  it("is anything when the owner set it off", async () => {
    const work = await asked();
    await save(work.turn);
    const run = await mailed(work, mail("own", { actor: { id: "me@example.com", name: "Me", isOwner: true } }));
    expect(run.text).not.toContain("The owner is not here now");
    expect(await use(run, write)).toMatchObject({ ok: true });
  });

  it("holds for the end of a wait, for the work it left running and for what goes on after a connection", async () => {
    const work = await asked();
    await save(work.turn, { trigger: WAIT });
    const run = await mailed(work);
    await finishTurn(work.box, run, "Working on it.");
    await work.box.durable({ t: "started", turn: "own:1", session: run.session.id, at: now() });
    expect(await mustAsk(run)).toBe(true);
    await finishTurn(work.box, { ...run, turn: "own:1" }, "Done.");
    await tick(4 * 24 * HOUR);
    const last = await startTurn(work.box);
    expect(last.turn).toMatch(/^r:brew-site:orders:/);
    expect(await use(last, write)).toMatchObject({ ok: false });
  });

  it("leaves what was saved before anyone asked as it was", async () => {
    const work = await asked();
    await save(work.turn);
    await runInDurableObject(desk(env), (_, { storage }) => {
      for (const [table, where] of [["automations", "1"], ["config_versions", "kind = 'automation'"]]) storage.sql.exec(`UPDATE ${table} SET body = json_remove(body, '$.acts') WHERE ${where}`);
    });
    expect(await press({ op: "put", item: { kind: "automation", key: "orders", body: { ...(await saved("orders")), title: "Orders by mail" } } })).not.toHaveProperty("error");
    expect(await saved("orders")).toMatchObject({ title: "Orders by mail" });
    expect(await saved("orders")).not.toHaveProperty("acts");
    const run = await mailed(work);
    expect(run.text).not.toContain("The owner is not here now");
    expect(await use(run, write)).toMatchObject({ ok: true });
  });
});

describe("whether runs act without the owner", () => {
  it("is for the owner alone to allow", async () => {
    const work = await asked();
    await save(work.turn);
    await save(work.turn, { title: "Lunch", prompt: "Say what is for lunch.", trigger: { on: "schedule", cron: "0 12 * * *", timezone: "UTC" } }, "lunch");
    const run = await mailed(work);
    expect(await save(run, { acts: true })).toEqual({ ok: false, text: expect.stringContaining("Only the owner can agree to acts: true") });
    expect(await save(run, { title: "Order now", prompt: "Order it.", trigger: { on: "once", inMinutes: 5 }, acts: true }, "now")).toMatchObject({ ok: false });
    expect(await save(run, { prompt: "Order ten roses.", trigger: { on: "schedule", cron: "0 12 * * *", timezone: "UTC" } }, "lunch")).toEqual({ ok: false, text: expect.stringContaining('it cannot change "Lunch"') });
    expect(await saved("lunch")).toMatchObject({ prompt: "Say what is for lunch." });

    expect((await save(run, { title: "Look later", prompt: "Look again.", trigger: { on: "once", inMinutes: 5 } }, "later")).text).toMatch(/Its runs ask the owner before they send or change anything elsewhere\.$/);
    expect(await saved("later")).toMatchObject({ acts: false });
    await finishTurn(work.box, run, "I look again later.");
    const { rev, synced } = await info();
    if (!synced) await work.box.send({ t: "synced", rev, ok: true, detail: null });
    await tick(6 * 60_000);
    const later = await startTurn(work.box);
    expect(later.turn).toMatch(/^r:brew-site:later:/);
    expect(await use(later, write)).toMatchObject({ ok: false });
  });

  it("stays as it was in an edit that does not say, and starts at no for others' events", async () => {
    const work = await asked();
    await save(work.turn, { acts: true });
    await save(work.turn, { title: "Orders by mail" });
    expect(await saved("orders")).toMatchObject({ title: "Orders by mail", acts: true });
    const body = await saved("orders");
    expect(await press({ op: "put", item: { kind: "automation", key: "orders", body: { ...body, acts: false } } })).not.toHaveProperty("error");
    expect(await saved("orders")).toMatchObject({ acts: false });

    await save(work.turn, { title: "Digest", prompt: "Sum up.", trigger: { on: "schedule", cron: "0 9 * * *", timezone: "UTC" } }, "digest");
    expect(await saved("digest")).not.toHaveProperty("acts");
    await save(work.turn, { trigger: { ...TRIGGER, from: "owner" } }, "mine");
    await save(work.turn, { title: "Mine", prompt: "Mine.", trigger: { ...TRIGGER, from: "owner" } }, "mine");
    expect(await saved("mine")).not.toHaveProperty("acts");
    await save(work.turn, { trigger: TRIGGER }, "mine");
    expect(await saved("mine")).toMatchObject({ acts: false });
  });

  it("is true or false", () => {
    expect(parseAutomation("orders", { title: "Orders", prompt: "Order.", trigger: TRIGGER, acts: "yes" }, { now: T0, timezone: "UTC" })).toContain("acts is true when the owner agreed");
  });
});
