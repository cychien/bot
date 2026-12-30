// The card an automation gets in the chat where the bot set it up: one a turn, true to what the automation is now.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AutomationCardData, automationCardData, parseAutomation } from "../src/automations";
import { cardLine } from "../src/catalog";
import type { CardView } from "../src/clientwire";
import type { Settings } from "../src/config";
import { automationLine } from "../web/src/automationLine";
import { Box, T0, bucky, call, device, fakeWorld, finishSilently, finishTurn, inbox, reset, rows, startTurn, tick } from "./harness";

const MINUTE = 60_000;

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
const owner = async (change: unknown): Promise<Settings> =>
  (await call(infoPath, { session: "cs_phone", method: "POST", body: JSON.stringify({ request: crypto.randomUUID(), base: (await info()).rev, change }) })).json();
const cards = async (): Promise<CardView[]> => (await rows("SELECT card FROM chat_messages WHERE role = 'card' ORDER BY id")).map((r) => JSON.parse(String(r.card)));

const BRIEF = { title: "Morning brief", prompt: "Sum up the inbox", trigger: { on: "schedule", cron: "0 9 * * *", timezone: "UTC" } };
const LATER = { title: "Check the site", prompt: "See whether it is up", trigger: { on: "once", inMinutes: 10 } };
const put = (key: string, body: object) => ({ op: "put", item: { kind: "automation", key, body } });
const save = (turn: string, key: string, body: object) => bucky(turn, "change_setting", { change: put(key, body) });

async function asked(text = "Every morning, sum up my inbox.") {
  const box = await Box.connect("bot-brew", { caps: ["config", "info", "check"] });
  const phone = await device();
  await phone.send({ t: "hello", since: null, timezone: "UTC" });
  await phone.send({ t: "send", bot: "brew-site", clientId: "ask", text });
  return { box, phone, turn: await startTurn(box) };
}

async function edit(turn: string, key: string, body: object) {
  const [{ version }] = JSON.parse((await bucky(turn, "list_settings", { kind: "automation", key })).text);
  return bucky(turn, "change_setting", { change: { ...put(key, body), ifVersion: version } });
}

describe("an automation the bot sets up", () => {
  it("gets one card a turn, among the words of that turn, that asks nothing of the owner", async () => {
    const { box, phone, turn } = await asked();
    expect((await save(turn.turn, "brief", BRIEF)).ok).toBe(true);
    expect((await edit(turn.turn, "brief", { trigger: { ...BRIEF.trigger, cron: "0 10 * * *" } })).ok).toBe(true);
    const card = {
      id: `auto:${turn.turn}:brief`, ability: "bucky", card: "automation", state: "open", outcome: null,
      data: { key: "brief", title: "Morning brief", on: "schedule", when: "Every day at 10:00", at: null, timezone: "UTC", paused: false },
    };
    expect(await cards()).toEqual([card]);
    expect(phone.events().findLast((e) => e.kind === "message")!.message.card).toEqual(card);
    await finishTurn(box, turn, "You get it at ten.");
    expect((await inbox()).items.map((i) => i.kind)).not.toContain("question");
    const saved = phone.events().findLast((e) => e.kind === "message" && e.message.role === "bot")!.message;
    expect(saved.process.steps.map((s: { kind: string }) => s.kind)).toContain("message");
  });

  it("stays true after the owner pauses, removes and restores it", async () => {
    const { turn } = await asked();
    await save(turn.turn, "brief", BRIEF);
    await owner(put("brief", { ...BRIEF, title: "Inbox", enabled: false }));
    expect(await cards()).toMatchObject([{ state: "open", data: { title: "Inbox", paused: true } }]);
    const { history } = await owner({ op: "remove", kind: "automation", key: "brief" });
    expect(await cards()).toMatchObject([{ state: "closed", outcome: "Removed", data: { title: "Inbox" } }]);
    await owner({ op: "undo", id: history[0]!.id });
    expect(await cards()).toMatchObject([{ state: "open", outcome: null }]);
  });

  it("is done once a one-time one ran", async () => {
    const { box, turn } = await asked("Check the site in 10 minutes.");
    await save(turn.turn, "later", LATER);
    expect(await cards()).toMatchObject([{ state: "open", data: { on: "once", when: null, at: T0 + 10 * MINUTE } }]);
    await finishTurn(box, turn, "I will.");
    await tick(10 * MINUTE + 2_000);
    expect(await cards()).toMatchObject([{ state: "closed", outcome: "Done" }]);
  });

  it("leaves no card behind from a run that finishes silently", async () => {
    const { box, turn } = await asked("Check the site in 10 minutes.");
    await save(turn.turn, "later", LATER);
    await finishTurn(box, turn, "I will.");
    await tick(10 * MINUTE + 2_000);
    const run = await startTurn(box);
    expect((await save(run.turn, "again", { ...LATER, title: "Check it again" })).ok).toBe(true);
    expect(await cards()).toHaveLength(2);
    expect((await finishSilently(run.turn)).ok).toBe(true);
    await finishTurn(box, run, "Nothing yet.");
    expect(await cards()).toMatchObject([{ data: { key: "later" } }]);
    expect((await info()).items.filter((i) => i.kind === "automation").map((i) => i.key)).toEqual(["again"]);
  });

  it("finds its cards by an index", async () => {
    const plan = await rows("EXPLAIN QUERY PLAN SELECT * FROM chat_messages WHERE bot = 'b' AND card_id GLOB 'auto:*' AND json_extract(card, '$.data.key') = 'k'");
    expect(plan.map((r) => String(r.detail)).join()).toContain("chat_messages_automation");
  });
});

describe("what the card says", () => {
  const data = (trigger: object, connection?: string): AutomationCardData => {
    const automation = parseAutomation("a", { title: "A", prompt: "p", trigger }, { now: T0, timezone: "UTC" });
    if (typeof automation === "string") throw new Error(automation);
    return automationCardData(automation, connection);
  };
  const line = (trigger: object, connection?: string) => automationLine(data(trigger, connection), T0, "UTC");

  it("says when it runs, or what sets it off", () => {
    expect(line({ on: "schedule", cron: "*/30 * * * *" })).toBe("Every 30 minutes");
    expect(line({ on: "schedule", cron: "0 9 * * *", timezone: "Asia/Taipei" })).toBe("Every day at 09:00 · Asia/Taipei");
    expect(line({ on: "once", inMinutes: 10 })).toMatch(/^Once · Today at \d\d:10$/);
    const mail = { on: "event", event: "google.mail", connection: "google", from: "anyone" };
    expect(line(mail)).toBe("Anyone sends you mail in Gmail");
    expect(line({ ...mail, once: true, until: "2093-12-10T12:00", timezone: "UTC" })).toMatch(/^Until Thu, Dec 10 at \d\d:00 · Anyone sends you mail in Gmail$/);
    expect(line({ on: "event", event: "webhook.received", connection: "shop", from: "anyone" }, "Shop orders")).toBe("Shop orders sends a notification");
  });

  it("is named by its automation where there is no room to draw it", () => {
    expect(cardLine({ ability: "bucky", card: "automation", data: { ...data({ on: "schedule", cron: "0 9 * * *" }) } })).toBe("A");
  });
});
