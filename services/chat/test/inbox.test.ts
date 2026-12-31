// The Inbox is meant to come down to nothing: what was sent to the owner leaves once they read it, and what a bot cannot
// go on without them for once it is resolved.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { Desk, desk } from "../src/desk";
import { Box, type Device, device, fakeWorld, inbox, now, reset, rows, settle, withCoding } from "./harness";

const BOT = "brew-site";
const MAIN = `main:${BOT}`;
const PR = { repo: "Cychien/brew-site", number: 12 };

let box: Box;
let phone: Device;
let laptop: Device;

beforeEach(async () => {
  await reset();
  fakeWorld();
  box = await Box.connect("bot-brew", { caps: ["config", "unattended"], repos: [PR.repo] });
  await withCoding();
  await box.send({ t: "synced", rev: box.received.filter((f) => f.t === "sync").at(-1)!.rev, ok: true, detail: null });
  [phone, laptop] = [await device(), await device()];
});

afterEach(() => {
  vi.restoreAllMocks();
});

const items = async (query = "") => (await inbox(query)).items.map(({ kind, summary }) => [kind, summary]);
const marked = async (tab = MAIN) => rows(`SELECT 1 FROM tabs WHERE id = '${tab}' AND COALESCE(seen, 0) < (SELECT MAX(id) FROM chat_messages WHERE tab = tabs.id AND role != 'owner')`).then((found) => found.length > 0);
const blockers = () => items("?filter=actions");
const see = (d: Device, tab: string | null = MAIN) => d.send({ t: "focus", bot: tab && BOT, tab });

let sent = 0;
async function ask(text: string, tab: string | null = null): Promise<string> {
  const clientId = `m${++sent}`;
  await phone.send({ t: "send", bot: BOT, tab, clientId, text });
  const { turn, session } = box.turns().at(-1)!;
  await box.durable({ t: "accepted", turn });
  await box.durable({ t: "started", turn, session: session.id, at: now() });
  return turn;
}

async function end(turn: string, reply: string, outcome: Record<string, unknown> = { kind: "done" }): Promise<void> {
  await box.durable({ t: "finished", turn, outcome, reply, usage: null, at: now() });
  await settle();
}

describe("what was sent to the owner", () => {
  it("lists a reply until any device shows its chat", async () => {
    await end(await ask("How is the site?"), "All well.");
    await end(await ask("And the shop?"), "Closed today.");
    expect(await items()).toEqual([["finished", "Closed today."], ["finished", "All well."]]);
    await see(laptop, "another");
    expect(await items()).toHaveLength(2);
    await see(laptop);
    expect(await items()).toEqual([]);
    expect(phone.events().at(-1)).toMatchObject({ kind: "tab" });
    expect(phone.events().findLast((e) => e.kind === "inbox")).toMatchObject({ unread: 0, needs: [] });
  });

  it("does not list what arrives in a chat the owner looks at", async () => {
    await see(phone);
    const turn = await ask("Watch the deploy");
    await box.durable({ t: "notify", turn, text: "It is slow today." });
    await end(turn, "", { kind: "error", message: "The model did not answer." });
    expect(await items()).toEqual([]);
  });

  it("lists a failed run and a note, but not among what waits for the owner", async () => {
    const turn = await ask("Watch the deploy");
    await box.durable({ t: "notify", turn, text: "It is slow today." });
    await end(turn, "", { kind: "error", message: "The model did not answer." });
    expect(await items()).toEqual([["error", "The model did not answer."], ["notice", "It is slow today."]]);
    expect(await blockers()).toEqual([]);
  });

  it("lets the owner read one without opening its chat, whose mark goes with the last one there", async () => {
    await end(await ask("How is the site?"), "All well.");
    await end(await ask("And the shop?"), "Closed today.");
    const [shop, site] = (await inbox()).items;
    await phone.send({ t: "inbox-read", id: shop!.id, through: false });
    expect(await items()).toEqual([["finished", "All well."]]);
    expect(await marked()).toBe(true);
    await phone.send({ t: "inbox-read", id: site!.id, through: false });
    expect(await items()).toEqual([]);
    expect(await marked()).toBe(false);
  });

  it("reads a whole chat without opening it", async () => {
    await end(await ask("How is the site?"), "All well.");
    await end(await ask("And the shop?"), "Closed today.");
    await phone.send({ t: "seen", bot: BOT, tab: MAIN });
    expect(await items()).toEqual([]);
    expect(await marked()).toBe(false);
    expect(laptop.events().findLast((e) => e.kind === "inbox")).toMatchObject({ unread: 0 });
  });

  it("reads all of it at once, but for what a bot waits on", async () => {
    const turn = await ask("Plan the launch");
    await box.durable({ t: "ask", turn, question: "Which market?", options: [], multi: false });
    await end(turn, "Tell me the market.");
    await phone.send({ t: "tab", op: "open", bot: BOT, tab: "other" });
    await end(await ask("How is the site?", "other"), "All well.");
    await phone.send({ t: "inbox-read", id: (await inbox()).items[0]!.id, through: true });
    expect(await items()).toEqual([["question", "Which market?"]]);
    expect(await marked("other")).toBe(false);
    expect(await blockers()).toEqual([["question", "Which market?"]]);
  });
});

describe("what a bot cannot go on without the owner for", () => {
  it("keeps what work left to the bot needs, however often it was seen, until the owner's next word there", async () => {
    const turn = await ask("/auto publish the site");
    await box.durable({ t: "notify", turn, text: "Add the API key, then tell me." });
    await end(turn, "All but the key is done.");
    await see(phone);
    await see(phone, null);
    expect(await blockers()).toEqual([["blocked", "Add the API key, then tell me."]]);
    await phone.send({ t: "tab", op: "open", bot: BOT, tab: "other" });
    await ask("How is the site?", "other");
    expect(await blockers()).toHaveLength(1);
    await ask("Added");
    expect(await blockers()).toEqual([]);
    expect(await items()).not.toContainEqual(["blocked", "Add the API key, then tell me."]);
  });

  it("keeps a step for the terminal until the owner takes it there or goes on without it", async () => {
    await box.send({ t: "hello", v: 1, project: BOT, sprite: BOT, url: "https://http--brew-site--default--bot-979.sprites.app", hot: [], repos: [], caps: ["config", "terminal"] });
    await end(await ask("Open the picker"), "Pick one.", { kind: "native-required" });
    await see(phone);
    expect((await blockers()).map(([kind]) => kind)).toEqual(["native"]);
    await phone.send({ t: "view", bot: BOT, tab: MAIN, view: "terminal", cols: 80, rows: 24 });
    expect(await blockers()).toEqual([]);
    await phone.send({ t: "tab", op: "open", bot: BOT, tab: "other" });
    await end(await ask("Open the picker", "other"), "Pick one.", { kind: "native-required" });
    expect(await blockers()).toHaveLength(1);
    await ask("Never mind", "other");
    expect(await blockers()).toEqual([]);
  });

  it("says one thing of a pull request, until it merged or the bot works on it again", async () => {
    const news = (event: object) => desk(env).coding(BOT, { ...PR, ...event } as Parameters<Desk["coding"]>[1]);
    await news({ type: "blocked", reason: "failed CI after 10 repairs" });
    await news({ type: "blocked", reason: "conflicts with main" });
    await see(phone);
    expect(await items()).toEqual([["blocked", "Cychien/brew-site#12 · conflicts with main"]]);
    await news({ type: "merged" });
    expect(await items()).toEqual([]);
    await news({ type: "blocked", number: 13, reason: "failed CI after 10 repairs" });
    expect(await blockers()).toHaveLength(1);
    await news({ type: "repair", number: 13, id: "1", head: "a".repeat(40), reasons: ["CI"] });
    expect(await blockers()).toEqual([]);
  });

  it("lets the owner dismiss what no card closes, and nothing else", async () => {
    const turn = await ask("/auto publish the site");
    await box.durable({ t: "notify", turn, text: "Add the API key." });
    await box.durable({ t: "ask", turn, question: "Which market?", options: [], multi: false });
    const listed = (await inbox()).items;
    expect(listed.map((i) => i.kind)).toEqual(["question", "blocked"]);
    for (const { id } of listed) await phone.send({ t: "inbox-dismiss", id });
    expect(await items()).toEqual([["question", "Which market?"]]);
    expect(laptop.events().findLast((e) => e.kind === "inbox")!.needs).toMatchObject([{ kind: "question" }]);
  });
});

it("keeps what an older Inbox listed, with only what still blocks a bot waiting for the owner", async () => {
  await ask("/auto publish the site");
  await runInDurableObject(desk(env), (_, state) => {
    const { sql } = state.storage;
    const add = (tab: string, text: string, inbox: string, read: number, ref: string | null = null, turn: string | null = null) =>
      sql.exec("INSERT INTO chat_messages (bot, tab, role, text, at, inbox, inbox_read, inbox_ref, turn) VALUES (?, ?, 'note', ?, 0, ?, ?, ?, ?)", BOT, tab, text, inbox, read, ref, turn);
    sql.exec("INSERT INTO tabs (id, bot, title, main, created_at, last_activity_at) VALUES ('t', ?, 'T', 0, 0, 0)", BOT);
    add("t", "a report in a chat seen since", "routine", 0);
    add("t", "a terminal step seen long ago", "native", 1);
    sql.exec("UPDATE tabs SET seen = (SELECT MAX(id) FROM chat_messages) WHERE id = 't'");
    add("t", "a new report", "routine", 0);
    add("t", "a result read in the Inbox", "finished", 1);
    add("t", "out of hours", "notice", 1, "paused");
    add(MAIN, "add the key", "notice", 1, null, box.turns()[0]!.turn);
    sql.exec("DROP INDEX chat_messages_blockers");
    sql.exec("DROP INDEX chat_messages_inbox_by_id");
    sql.exec("CREATE INDEX chat_messages_listed ON chat_messages (id) WHERE inbox_read = 0");
    sql.exec("CREATE INDEX chat_messages_needs ON chat_messages (tab) WHERE inbox = 'question'");
    new Desk(state, env as unknown as Env);
  });
  expect(await blockers()).toEqual([["blocked", "add the key"], ["blocked", "out of hours"]]);
  expect(await items()).toEqual([...(await blockers()), ["routine", "a new report"]]);
  expect(await rows("SELECT name FROM sqlite_master WHERE name IN ('chat_messages_needs', 'chat_messages_listed', 'chat_messages_inbox_by_id')")).toEqual([{ name: "chat_messages_inbox_by_id" }]);
});
