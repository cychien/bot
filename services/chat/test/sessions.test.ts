import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPage, TabView } from "../src/clientwire";
import { desk } from "../src/desk";
import { excerpt, searchQuery, searchTerms } from "../src/messageSearch";
import { SNAPSHOT_CONVERSATIONS, SNAPSHOT_TABS } from "../src/sessionLimits";
import { SESSION_PAGE, separateConversations } from "../src/sessions";
import { Box, call, device, fakeWorld, now, reset, rows, settle, tick } from "./harness";

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

type Device = Awaited<ReturnType<typeof device>>;

const inDesk = <T>(work: (sql: SqlStorage) => T): Promise<T> => runInDurableObject(desk(env), (_, state) => work(state.storage.sql));

async function page(query = ""): Promise<SessionPage> {
  const res = await call(`/v1/client/bots/brew-site/sessions${query}`, { session: "cs_phone" });
  expect(res.status).toBe(200);
  return res.json();
}

const names = async (query = "") => (await page(query)).items.map(({ tab }) => tab.title);

async function open(phone: Device, tab: string): Promise<void> {
  await phone.send({ t: "tab", op: "open", bot: "brew-site", tab });
}

let sent = 0;
async function talk(box: Box, phone: Device, tab: string, text: string, reply: string): Promise<{ turn: string; session: string }> {
  const clientId = `s${++sent}`;
  await phone.send({ t: "send", bot: "brew-site", tab, clientId, text });
  await settle();
  const { turn, session } = box.turns().find((t) => t.turn === `c:${clientId}`)!;
  await box.durable({ t: "accepted", turn });
  await box.durable({ t: "started", turn, session: session.id, at: now() });
  await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply, usage: null, at: now() });
  await tick(1_000);
  return { turn, session: session.id };
}

async function linked(caps: string[] = ["release"]): Promise<{ box: Box; phone: Device }> {
  const box = await Box.connect("bot-brew", { caps });
  await tick(0);
  return { box, phone: await device("cs_phone") };
}

const released = (box: Box) => box.received.filter((f) => f.t === "release");
const lastTab = (phone: Device, id: string) => phone.events().filter((e) => e.kind === "tab" && e.tab.id === id).at(-1)?.tab as TabView | undefined;

describe("search words", () => {
  it("finds Chinese by any run of characters and other words by their start", () => {
    expect(searchTerms("修正 Login 頁面 v2")).toBe("修正 正 login 頁面 面 v 2");
    expect(searchQuery("正")).toBe('"正"*');
    expect(searchQuery("登入頁面")).toBe('"登入 入頁 頁面"');
    expect(searchQuery("Fix log")).toBe('"fix"* AND "log"*');
    expect(searchQuery("?! ")).toBeNull();
  });

  it("shows the words around what was found", () => {
    expect(excerpt(`${"a".repeat(100)} the login page loops`, "login")).toBe(`…${"a".repeat(19)} the login page loops`);
    expect(excerpt("short line", "nowhere")).toBe("short line");
  });
});

describe("history", () => {
  it("lists what was used, the last active first, and leaves out a session nobody wrote in", async () => {
    const { box, phone } = await linked();
    await talk(box, phone, "main:brew-site", "make the hero blue", "The hero is blue.");
    await open(phone, "tab-a");
    await talk(box, phone, "tab-a", "fix the login page", "Fixed.");
    await open(phone, "tab-b");
    await talk(box, phone, "main:brew-site", "and the footer", "The footer too.");
    const { items, next } = await page();
    expect(items.map(({ tab, line, message }) => [tab.id, tab.title, line, message])).toEqual([
      ["main:brew-site", "make the hero blue", "The footer too.", null],
      ["tab-a", "fix the login page", "Fixed.", null],
    ]);
    expect(next).toBeNull();
    await inDesk((sql) => sql.exec("INSERT INTO chat_messages (bot, tab, role, text, card, at) VALUES ('brew-site', 'tab-a', 'card', '', ?, 1), ('brew-site', 'tab-a', 'bot', '', NULL, 1)",
      JSON.stringify({ id: "q:1", ability: "bucky", card: "question", data: { question: "Ship it?" }, state: "open", outcome: null })));
    expect((await page()).items[1]!.line).toBe("Ship it?");
    expect((await call("/v1/client/bots/brew-site/sessions/tab-a", { session: "cs_phone" })).status).toBe(200);
    expect((await call("/v1/client/bots/other/sessions/tab-a", { session: "cs_phone" })).status).toBe(404);
    expect((await call("/v1/client/bots/brew-site/sessions")).status).toBe(401);
  });

  it("searches everything said, in any language, by name or by content", async () => {
    const { box, phone } = await linked();
    await open(phone, "tab-a");
    await talk(box, phone, "tab-a", "幫我修正登入頁面", "Safari 的無限迴圈已經修好了。");
    await talk(box, phone, "tab-a", "thanks", "You are welcome.");
    await open(phone, "tab-b");
    await talk(box, phone, "tab-b", "Plan the pricing page", "Three plans.");
    const search = (q: string) => names(`?q=${encodeURIComponent(q)}`);
    expect(await search("登入")).toEqual(["幫我修正登入頁面"]);
    expect(await search("迴")).toEqual(["幫我修正登入頁面"]);
    expect(await search("無限迴圈")).toEqual(["幫我修正登入頁面"]);
    expect(await search("SAFARI")).toEqual(["幫我修正登入頁面"]);
    expect(await search("pric")).toEqual(["Plan the pricing page"]);
    expect(await search("頁面登入")).toEqual([]);
    const hit = (await page(`?q=${encodeURIComponent("迴圈")}`)).items[0]!;
    expect(hit.line).toBe("Safari 的無限迴圈已經修好了。");
    expect((await rows("SELECT text FROM chat_messages WHERE id = ?", hit.message))[0]!.text).toBe("Safari 的無限迴圈已經修好了。");
    await phone.send({ t: "tab", op: "rename", bot: "brew-site", tab: "tab-b", title: "Money 100%" });
    await settle();
    expect(await search("100%")).toEqual(["Money 100%"]);
    await phone.send({ t: "tab", op: "delete", bot: "brew-site", tab: "tab-a" });
    await settle();
    expect(await search("登入")).toEqual([]);
  });

  it("pages through many sessions without repeating or missing one, and a snapshot carries only the recent ones", async () => {
    const { phone } = await linked();
    const total = 2_000;
    await inDesk((sql) => {
      for (let i = 0; i < total; i++) {
        const id = `many-${i}`;
        sql.exec("INSERT INTO tabs (id, bot, title, current, main, created_at, last_activity_at) VALUES (?, 'brew-site', ?, NULL, 0, ?, ?)", id, `Session ${i}`, i, 1_000 + Math.floor(i / 3));
        for (let n = 0; n < 5; n++) sql.exec("INSERT INTO chat_messages (bot, tab, role, text, at) VALUES ('brew-site', ?, 'owner', ?, ?)", id, `topic ${i} part ${n}`, i);
      }
    });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const found: SessionPage = await page(cursor ? `?before=${cursor}` : "");
      expect(found.items.length).toBeLessThanOrEqual(SESSION_PAGE);
      seen.push(...found.items.map(({ tab }) => tab.id));
      cursor = found.next;
    } while (cursor);
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
    expect(await names("?q=topic%201234")).toEqual(["Session 1234"]);

    phone.close();
    const later = await device("cs_phone", null);
    const { tabs, messages } = later.frames[0] as unknown as { tabs: TabView[]; messages: { tab: string }[] };
    expect(tabs.length).toBeLessThanOrEqual(SNAPSHOT_TABS + 1);
    expect(tabs.map(({ id }) => id)).toContain(`many-${total - 1}`);
    expect(new Set(messages.map((m) => m.tab)).size).toBeLessThanOrEqual(SNAPSHOT_CONVERSATIONS + 1);
  });
});

describe("closing a tab", () => {
  it("keeps the session in History and gives its idle process back, once no device shows it", async () => {
    const { box, phone } = await linked();
    await open(phone, "tab-a");
    const { session } = await talk(box, phone, "tab-a", "fix the login page", "Fixed.");
    const mac = await device("cs_phone");
    await mac.send({ t: "focus", bot: "brew-site", tab: "tab-a" });
    await phone.send({ t: "tab", op: "leave", bot: "brew-site", tab: "tab-a" });
    await settle();
    expect(released(box)).toEqual([]);
    await mac.send({ t: "focus", bot: null });
    await mac.send({ t: "tab", op: "leave", bot: "brew-site", tab: "tab-a" });
    await settle();
    expect(released(box)).toEqual([{ t: "release", session }]);
    expect(await names()).toEqual(["fix the login page"]);
    expect(await rows("SELECT closed_at FROM tabs WHERE id = 'tab-a'")).toEqual([{ closed_at: null }]);
  });

  it("lets running work finish, then gives its process back, unless the owner came back", async () => {
    const { box, phone } = await linked();
    for (const [tab, back] of [["tab-a", false], ["tab-b", true]] as const) {
      await open(phone, tab);
      await phone.send({ t: "send", bot: "brew-site", tab, clientId: `long-${tab}`, text: `long job ${tab}` });
      await settle();
      const { turn, session } = box.turns().at(-1)!;
      await box.durable({ t: "accepted", turn });
      await phone.send({ t: "tab", op: "leave", bot: "brew-site", tab });
      if (back) await phone.send({ t: "focus", bot: "brew-site", tab });
      await settle();
      expect(box.received.filter((f) => f.t === "stop")).toEqual([]);
      const before = released(box).length;
      await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
      await settle();
      expect(released(box).slice(before)).toEqual(back ? [] : [{ t: "release", session: session.id }]);
    }
  });

  it("asks nothing of a box that cannot give a process back", async () => {
    const { box, phone } = await linked([]);
    await open(phone, "tab-a");
    await talk(box, phone, "tab-a", "hi", "hello");
    await phone.send({ t: "tab", op: "leave", bot: "brew-site", tab: "tab-a" });
    await settle();
    expect(released(box)).toEqual([]);
  });

  it("forgets a session nobody used", async () => {
    const { phone } = await linked();
    await open(phone, "tab-a");
    await phone.send({ t: "tab", op: "leave", bot: "brew-site", tab: "tab-a" });
    await settle();
    expect(await rows("SELECT id FROM tabs WHERE id = 'tab-a'")).toEqual([]);
  });

  it("keeps an automation's run in Run history until the owner writes in it", async () => {
    const { box, phone } = await linked();
    await inDesk((sql) => {
      sql.exec("INSERT INTO tabs (id, bot, title, current, main, created_at, last_activity_at, closed_at, automation, listed) VALUES ('run-1', 'brew-site', 'Morning brief', NULL, 0, 5, 5, 5, 'morning', 0)");
      sql.exec("INSERT INTO chat_messages (bot, tab, role, text, at) VALUES ('brew-site', 'run-1', 'bot', 'Two mails.', 5)");
    });
    expect(await names()).toEqual([]);
    expect(await names("?list=runs")).toEqual(["Morning brief"]);
    await phone.send({ t: "tab", op: "reopen", bot: "brew-site", tab: "run-1" });
    await settle();
    expect(lastTab(phone, "run-1")!.joined).toBeUndefined();
    await talk(box, phone, "run-1", "tell me more", "Here.");
    expect(lastTab(phone, "run-1")).toMatchObject({ joined: true, closedAt: null });
    expect(await names()).toEqual(["Morning brief"]);
    expect(await names("?list=runs")).toEqual(["Morning brief"]);
  });
});

describe("tabs that held several conversations", () => {
  it("gives each conversation a session of its own, losing nothing", async () => {
    await linked();
    const phone = await device("cs_phone", null);
    const seq = (phone.frames[0] as { seq: number }).seq;
    await inDesk((sql) => {
      sql.exec("DELETE FROM tabs");
      const session = (id: string, tab: string, fresh = 0) => sql.exec("INSERT INTO sessions (id, project, tab, created_at, last_turn_at, fresh) VALUES (?, 'brew-site', ?, 1, 1, ?)", id, tab, fresh);
      const say = (tab: string, session: string | null, role: string, text: string, at: number) => sql.exec("INSERT INTO chat_messages (bot, tab, session, role, text, at) VALUES ('brew-site', ?, ?, ?, ?, ?)", tab, session, role, text, at);
      const tab = (id: string, title: string, current: string, main: number) => sql.exec("INSERT INTO tabs (id, bot, title, current, main, created_at, last_activity_at) VALUES (?, 'brew-site', ?, ?, ?, 1, 1)", id, title, current, main);
      tab("main:brew-site", "Main", "m2", 1);
      session("m1", "main:brew-site"); session("m2", "main:brew-site");
      say("main:brew-site", "m1", "owner", "first topic", 10); say("main:brew-site", "m1", "bot", "one", 11);
      say("main:brew-site", null, "divider", "", 12);
      say("main:brew-site", "m2", "owner", "second topic", 20); say("main:brew-site", "m2", "bot", "two", 21);
      tab("tab-a", "third topic", "a2", 0);
      session("a1", "tab-a"); session("a2", "tab-a", 1);
      say("tab-a", "a1", "owner", "third topic", 30); say("tab-a", "a1", "bot", "three", 31);
      say("tab-a", null, "divider", "", 32);
      const total = () => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_messages WHERE role != 'divider'").one().n;
      const before = total();
      separateConversations(sql);
      expect(total()).toBe(before);
    });
    const back = await device("cs_phone", seq);
    expect(back.frames[0]!.t).toBe("snapshot");
    expect((await page()).items.map(({ tab, line }) => [tab.title, line, tab.lastActivityAt])).toEqual([["third topic", "three", 31], ["second topic", "two", 21], ["first topic", "one", 11]]);
    expect(await rows("SELECT t.title, s.id AS session FROM tabs t JOIN sessions s ON s.id = t.current AND s.tab = t.id ORDER BY s.id")).toEqual([
      { title: "third topic", session: "a1" }, { title: "first topic", session: "m1" }, { title: "second topic", session: "m2" },
    ]);
    expect(await rows("SELECT COUNT(*) AS n FROM chat_messages WHERE role = 'divider'")).toEqual([{ n: 0 }]);
  });
});
