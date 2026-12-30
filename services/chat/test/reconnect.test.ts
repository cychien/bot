import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionHealth, ConnectorEvent } from "../../gateway/src/connector";
import type { BotId } from "../../gateway/src/identity";
import type { CardView } from "../src/clientwire";
import type { ConnectionInfo, Settings } from "../src/config";
import { desk } from "../src/desk";
import { Box, bucky, call, device, fakeWorld, finishTurn, inbox, now, reset, rows, startTurn, tick } from "./harness";

const LABEL = "me@example.com, Gmail and Calendar";
const MAIN = "main:brew-site";

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const infoPath = "/v1/client/bots/brew-site/info";
const info = async (): Promise<Settings> => (await call(infoPath, { session: "cs_phone" })).json();
const google = async (): Promise<ConnectionInfo> => (await info()).connections!.find((c) => c.id === "google")!;
const connected = (label = LABEL) => desk(env).connectionChanged("brew-site", { id: "google", provider: "google", label }, "google");
const stands = (health: Partial<ConnectionHealth> = {}) => desk(env).connectionStands("brew-site", "google", { ended: false, missing: {}, ...health });
const cards = async () => (await rows("SELECT card, tab FROM chat_messages WHERE json_extract(card, '$.card') = 'connect' ORDER BY id")).map((r) => ({ ...(JSON.parse(String(r.card)) as CardView), tab: r.tab }));
const notes = async () => (await rows("SELECT text FROM chat_messages WHERE role = 'note' ORDER BY id")).map((r) => r.text);

const mailRule = (key: string, title: string, trigger: Record<string, unknown> = {}, body: Record<string, unknown> = {}) => ({
  change: { op: "put", item: { kind: "automation", key, body: { title, prompt: "Sum it up.", trigger: { on: "event", connection: "google", event: "google.mail", from: "anyone", filter: { thread_id: "t1" }, ...trigger }, ...body } } },
});
const mail = (id: string, fields: Record<string, string>): ConnectorEvent => ({
  id, kind: "google.mail", bot: "brew-site" as BotId, connection: "google", actor: { id: "ana@example.com", name: "Ana", isOwner: false }, place: "me@example.com", source: "Gmail from Ana", text: "Friday", fields, reply: null, at: now(),
});
const WAIT = { once: true, until: "2093-12-10T18:00", timezone: "UTC" };

async function asked(text = "Ask Ana when she can come.") {
  const box = await Box.connect("bot-brew", { caps: ["config", "info", "check"] });
  const phone = await device();
  await phone.send({ t: "hello", since: null, timezone: "UTC" });
  await connected();
  await phone.send({ t: "send", bot: "brew-site", clientId: "ask", text });
  const turn = await startTurn(box);
  return { box, phone, turn };
}

describe("a provider that lets the bot in no more", () => {
  it("has the owner connect it again in the chat that waits for something there, and the wait goes on", async () => {
    const { box, turn } = await asked();
    await bucky(turn.turn, "change_setting", mailRule("triage", "Inbox triage", { filter: {} }));
    await bucky(turn.turn, "change_setting", mailRule("reply", "Ana's reply", WAIT));
    await finishTurn(box, turn, "I asked her.");
    const said = await notes();

    expect(await stands({ ended: true })).toBe(true);
    expect(await cards()).toMatchObject([{
      card: "connect", state: "open", tab: MAIN,
      data: { id: "google", title: "Connect Google again", reason: "Your bot's access to Google ended, and Ana's reply and 1 more need it." },
    }]);
    expect((await inbox()).items).toMatchObject([{ kind: "connection", tab: MAIN }, {}]);
    expect(await google()).toMatchObject({ ended: true, waiting: true });
    await stands({ ended: true, missing: { "google.event_soon": "This bot's Google connection does not include Calendar." } });
    expect(await cards()).toHaveLength(1);

    await connected();
    await stands();
    expect(await cards()).toMatchObject([{ state: "closed", outcome: "Connected" }]);
    expect(await google()).not.toHaveProperty("ended");
    expect(box.turns()).toHaveLength(1);
    expect(await notes()).toEqual(said);
    const { rev, synced } = await info();
    if (!synced) await box.send({ t: "synced", rev, ok: true, detail: null });
    await desk(env).trigger([mail("m1", { thread_id: "t1" })]);
    await tick(0);
    expect(box.turns().map((t) => t.turn)).toContain("e:brew-site:reply:m1");
  });

  it("seeks what a chat waits for in all that came meanwhile, and lets a standing trigger take up only the newest", async () => {
    const { box, turn } = await asked();
    await bucky(turn.turn, "change_setting", mailRule("triage", "Inbox triage", { filter: {} }));
    await bucky(turn.turn, "change_setting", mailRule("reply", "Ana's reply", WAIT));
    await finishTurn(box, turn, "I asked her.");
    const { rev, synced } = await info();
    if (!synced) await box.send({ t: "synced", rev, ok: true, detail: null });
    const missed = Array.from({ length: 60 }, (_, i) => mail(`m${i}`, { thread_id: i === 2 ? "t1" : "t9" }));
    const runs = (await desk(env).trigger(missed)).map((r) => r.runs);
    expect(runs[2]).toBe(1);
    expect(runs.filter((n, i) => n > 0 && i !== 2)).toHaveLength(20);
    expect(runs.slice(40)).toEqual(Array(20).fill(1));
    expect(await rows("SELECT id FROM turns WHERE id LIKE 'e:%:reply:%'")).toEqual([{ id: "e:brew-site:reply:m2" }]);
  });

  it("asks in the bot's main chat when only standing triggers listen there, and is settled once the account is connected again for another bot", async () => {
    const { box, turn } = await asked();
    await bucky(turn.turn, "change_setting", mailRule("triage", "Inbox triage", { filter: {} }));
    await finishTurn(box, turn, "I will.");
    await stands({ ended: true });
    expect(await cards()).toMatchObject([{ tab: MAIN, data: { reason: "Your bot's access to Google ended, and Inbox triage needs it." } }]);
    await stands();
    expect(await cards()).toMatchObject([{ state: "closed", outcome: "Connected" }]);
  });

  it("asks once, and leaves it at that when the owner puts the card away", async () => {
    const { box, turn } = await asked();
    await bucky(turn.turn, "change_setting", mailRule("reply", "Ana's reply", WAIT));
    await finishTurn(box, turn, "I asked her.");
    await stands({ ended: true });
    const [card] = await cards();
    await call(`/v1/client/cards/${encodeURIComponent(card!.id)}`, { session: "cs_phone", method: "POST", body: JSON.stringify({ action: "bucky.resolve", params: { resolve: "dismissed" } }) });
    await stands({ ended: true, missing: { "google.event_soon": "This bot's Google connection does not include Calendar." } });
    expect(await cards()).toMatchObject([{ state: "closed", outcome: "Dismissed" }]);
    expect((await inbox()).items.filter((i) => i.kind === "connection")).toEqual([]);
    expect(box.turns()).toHaveLength(1);
  });

  it("disturbs nobody while nothing listens there, and lets the bot ask when it needs it", async () => {
    const { box, turn } = await asked("What did Ana write?");
    await stands({ ended: true });
    expect(await cards()).toEqual([]);
    const [listed] = JSON.parse((await bucky(turn.turn, "list_settings", { kind: "connector", key: "google" })).text);
    expect(listed.body).toMatchObject({ status: "ended", enabled: false, use: "request_connector" });
    expect((await bucky(turn.turn, "change_setting", mailRule("reply", "Ana's reply", WAIT))).text).toContain("Google no longer lets this bot in. Ask the owner to connect it again with request_connector");
    expect((await bucky(turn.turn, "request_connector", { id: "google", provider: "google", reason: "Read what Ana wrote." })).ok).toBe(true);
    expect(await cards()).toMatchObject([{ state: "open", data: { title: "Connect Google again", reason: "Read what Ana wrote." } }]);
    await finishTurn(box, turn, "Google wants you to sign in again.");
    await connected();
    const next = await startTurn(box);
    expect(next).toMatchObject({ turn: expect.stringMatching(/^connected:/), session: { id: turn.session.id } });
    expect(next.text).toContain("Carry on with what you asked it for.");
  });

  it("moves its request to the chat where the bot asks for it", async () => {
    const { box, turn } = await asked();
    await bucky(turn.turn, "change_setting", mailRule("triage", "Inbox triage", { filter: {} }));
    await stands({ ended: true });
    await bucky(turn.turn, "request_connector", { id: "google", provider: "google", reason: "Read what Ana wrote." });
    expect(await cards()).toMatchObject([{ state: "closed", outcome: "Asked again" }, { state: "open", data: { reason: "Read what Ana wrote." } }]);
    await finishTurn(box, turn, "Please sign in again.");
    await connected();
    expect(box.turns().at(-1)!.turn).toMatch(/^connected:/);
  });

  it("is not brought up while the owner paused the connection", async () => {
    const { turn } = await asked();
    await bucky(turn.turn, "change_setting", mailRule("triage", "Inbox triage", { filter: {} }));
    await call("/v1/client/bots/brew-site/connectors/google", { session: "cs_phone", method: "POST", body: JSON.stringify({ op: "toggle", enabled: false }) });
    await stands({ ended: true });
    expect(await cards()).toEqual([]);
  });

  it("is told to the gateway as unknown when the bot has no such connection", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    expect(await stands()).toBe(false);
  });
});

describe("an event that cannot come", () => {
  const missing = { "google.mail": "Gmail does not tell this Bucky about new mail." };

  it("starts nothing new, and the bot hears why and what else it can do", async () => {
    const { turn } = await asked();
    await stands({ missing });
    const [listed] = JSON.parse((await bucky(turn.turn, "list_settings", { kind: "connector", key: "google" })).text);
    expect(listed.body).toMatchObject({ status: "connected", events: ["google.event_soon"] });
    const answer = await bucky(turn.turn, "change_setting", mailRule("reply", "Ana's reply", WAIT));
    expect(answer).toMatchObject({ ok: false, text: expect.stringMatching(/^Gmail does not tell this Bucky about new mail\. So it could not start this\. Choose another way in:/) });
    await stands();
    expect((await bucky(turn.turn, "change_setting", mailRule("reply", "Ana's reply", WAIT))).ok).toBe(true);
  });

  it("leaves what was saved before editable", async () => {
    const { turn } = await asked();
    await bucky(turn.turn, "change_setting", mailRule("triage", "Inbox triage", { filter: {} }));
    await stands({ missing });
    const { rev } = await info();
    const pause = mailRule("triage", "Inbox triage", { filter: {} }, { enabled: false }).change;
    expect((await call(infoPath, { session: "cs_phone", method: "POST", body: JSON.stringify({ request: "pause", base: rev, change: pause }) })).status).toBe(200);
  });
});
