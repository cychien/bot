// An ability's cards in a bot's chat (spec/ability.md, Cards): the bot shows one of an ability it has, with data its
// fields allow; the owner's buttons close it, or undo a change; the bot hears how it
// ended; and a card stored before abilities drew cards still reads.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CardView, storedCard } from "../src/clientwire";
import { desk } from "../src/desk";
import type { BuckyAnswer } from "../src/wire";
import { Box, call, device, fakeWorld, gateway, inbox, now, reset, rows, tick, type World, withCoding } from "./harness";
import { subscriber } from "./push";

let world: World;

beforeEach(async () => {
  await reset();
  world = fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function bucky(tool: string, args: unknown, id = crypto.randomUUID()): Promise<BuckyAnswer> {
  const res = await call("/v1/box/change", { method: "POST", origin: null, headers: { authorization: "Bearer bot-brew" }, body: JSON.stringify({ id, turn: "c:c1", tool, args }) });
  return res.json();
}

/** A bot with Coding, mid-turn in its main tab. */
async function working() {
  const box = await Box.connect("bot-brew", { caps: ["config"], repos: ["cychien/brew-site"] });
  await withCoding();
  const sync = box.received.filter((f) => f.t === "sync").at(-1)!;
  await box.send({ t: "synced", rev: sync.rev, ok: true, detail: null });
  const phone = await device();
  await phone.send({ t: "send", bot: "brew-site", clientId: "c1", text: "make the hero blue" });
  await box.durable({ t: "accepted", turn: "c:c1" });
  await box.durable({ t: "started", turn: "c:c1", session: box.turns()[0]!.session.id, at: now() });
  return { box, phone, session: box.turns()[0]!.session.id };
}

const shown = async (): Promise<CardView[]> => (await rows("SELECT card FROM chat_messages WHERE role = 'card' ORDER BY id")).map((r) => JSON.parse(String(r.card)));
const press = (id: string, action: string, params: Record<string, unknown> = {}) =>
  call(`/v1/client/cards/${encodeURIComponent(id)}`, { session: "cs_phone", method: "POST", body: JSON.stringify({ action, params }) });

const READY = { repo: "cychien/brew-site", number: 12, title: "Make the hero blue", summary: "The hero is blue now.", url: "https://github.com/cychien/brew-site/pull/12" };

describe("a turn as it happened", () => {
  it("keeps each file and card after the words that led to it, live and once saved", async () => {
    const { box, phone } = await working();
    const say = (text: string) => box.send({ t: "progress", turn: "c:c1", steps: [{ kind: "text", text }] });
    await say("Checking the page.");
    await box.send({ t: "delta", turn: "c:c1", text: "Here is" });
    const uploaded = await call("/v1/box/artifacts?turn=c:c1&id=0b7d2c1e-6a49-4c8e-9a51-3f0e8d6b2a10&name=report.html", { method: "PUT", body: "<p>Hero</p>", headers: { authorization: "Bearer bot-brew" } });
    const file = await uploaded.json<{ key: string }>();
    await say("Here is the report.");
    await box.durable({ t: "ask", turn: "c:c1", question: "Ship it?", options: ["Yes", "No"], multi: false });
    await tick(0);
    const id = Number((await rows("SELECT id FROM chat_messages WHERE role = 'card'"))[0]!.id);
    const inOrder = [
      { kind: "text", text: "Checking the page." },
      { kind: "text", text: "Here is the report." },
      { kind: "file", file: expect.objectContaining({ key: file.key }) },
      { kind: "message", id },
    ];
    expect((await device()).frames[0]!.turns).toMatchObject([{ id: "c:c1", steps: inOrder }]);
    const marked = phone.frames.findIndex((f) => f.t === "step" && f.steps.some((step: { kind: string }) => step.kind === "message"));
    expect(marked).toBeGreaterThan(-1);
    expect(marked).toBeLessThan(phone.frames.findIndex((f) => f.t === "event" && f.kind === "message" && f.message.role === "card"));

    await box.durable({ t: "finished", turn: "c:c1", outcome: { kind: "done" }, reply: "Tell me when you decide.", usage: null, at: now() });
    await tick(0);
    const saved = phone.events().findLast((e) => e.kind === "message" && e.message.role === "bot")!.message;
    expect(saved.process.steps).toEqual(inOrder);
    expect(saved.attachments).toEqual([file]);
  });

  it("knows the words that only tell how the work goes, and which messages the owner wrote", async () => {
    const { box, phone } = await working();
    await box.send({ t: "progress", turn: "c:c1", steps: [{ kind: "text", text: "No key is here, so I try the browser.", answer: false, aside: true }] });
    await phone.send({ t: "send", bot: "brew-site", clientId: "c2", text: "How long will it take?" });
    await box.durable({ t: "ask", turn: "c:c1", question: "Ship it?", options: ["Yes", "No"], multi: false });
    await tick(0);
    const steps = (await device()).frames[0]!.turns.find((turn: { id: string }) => turn.id === "c:c1").steps;
    expect(steps).toEqual([
      { kind: "text", text: "No key is here, so I try the browser.", answer: false, aside: true },
      { kind: "message", id: expect.any(Number), owner: true },
      { kind: "message", id: expect.any(Number) },
    ]);
  });
});

describe("dismissing a question", () => {
  it("clears only the selected request on every device without answering or starting a turn", async () => {
    const { box, phone } = await working();
    const laptop = await device();
    const ask = { t: "ask" as const, turn: "c:c1", question: "Sign in to Todoist", options: ["已登入"], multi: false };
    const seq = await box.durable(ask);
    await box.durable({ ...ask, question: "Which project?", options: [] });
    await box.durable({ t: "finished", turn: "c:c1", outcome: { kind: "done" }, reply: "Waiting for sign-in.", usage: null, at: now() });
    const [first, other] = await shown();
    const [remaining, login] = (await inbox("?filter=actions")).items;
    await phone.send({ t: "inbox-read", id: login!.id, through: false });
    const dismiss = () => press(first!.id, "bucky.resolve", { resolve: "dismissed" });
    expect((await dismiss()).status).toBe(200);
    await box.send({ ...ask, seq });
    await tick(0);
    expect(await shown()).toEqual([{ ...first, state: "closed", outcome: "Dismissed" }, other]);
    expect((await inbox()).items).toEqual([remaining]);
    for (const client of [phone, laptop]) {
      expect(client.events().findLast(e => e.kind === "inbox")?.needs).toMatchObject([{ id: remaining!.id }]);
      expect(client.events().findLast(e => e.kind === "message")?.message.card).toMatchObject({ id: first!.id, outcome: "Dismissed" });
    }
    await dismiss();
    expect(await rows("SELECT id FROM turns")).toEqual([{ id: "c:c1" }]);
    expect(await rows("SELECT text FROM chat_messages WHERE role = 'owner'")).toEqual([{ text: "make the hero blue" }]);
    await phone.send({ t: "send", bot: "brew-site", clientId: "c2", text: "已登入" });
    expect((await shown()).map(c => c.outcome)).toEqual(["Dismissed", "Answered"]);
    expect((await inbox("?filter=actions")).items).toEqual([]);
  });
});

describe("the bot's show_card", () => {
  it("pushes once when an automatic pull request changes to a review in the focused chat", async () => {
    const { phone } = await working();
    const { sub, read } = await subscriber("https://push.example/phone");
    await desk(env).subscribe(sub, { device: "phone", session: "s_phone" });
    await phone.send({ t: "focus", bot: "brew-site", tab: "main:brew-site" });
    await bucky("show_card", { ability: "coding", card: "change-ready", data: { ...READY, head: "a".repeat(40) } });
    const [card] = await shown();
    expect(card?.autoMerge).toBe(true);
    await tick(0);
    expect(world.pushes).toEqual([]);
    await bucky("update_card", { card: card!.id, data: { head: "b".repeat(40) } });
    await bucky("update_card", { card: card!.id, data: { title: "New title" } });
    await tick(0);
    expect(world.pushes).toHaveLength(1);
    expect(JSON.parse(await read(world.pushes[0]!.body)).body).toBe("Review cychien/brew-site#12: Make the hero blue");
  });

  it("keeps automatic PRs in the conversation and All, reserving Needs you for reviews", async () => {
    await working();
    const inbox = async (query = "") => {
      const res = await call("/v1/client/inbox" + query, { session: "cs_phone" });
      return (await res.json<{ items: { kind: string }[] }>()).items.map(item => item.kind);
    };
    const show = (head: string) => bucky("show_card", { ability: "coding", card: "change-ready", data: { ...READY, head } });
    expect((await show("a".repeat(40))).ok).toBe(true);
    expect(await inbox("?filter=actions")).toEqual([]);
    expect(await inbox()).toEqual(["pull"]);
    const [card] = await shown();
    expect(card).toMatchObject({ state: "open", autoMerge: true });
    await bucky("update_card", { card: card!.id, data: { title: "Still running CI" } });
    expect(await inbox("?filter=actions")).toEqual([]);
    expect((await show("b".repeat(40))).ok).toBe(true);
    expect(await inbox("?filter=actions")).toEqual(["review"]);
    expect((await shown()).map(c => c.state)).toEqual(["closed", "open"]);
  });

  it("shows a card of an ability the bot has, with the data its fields allow, in the turn's tab", async () => {
    await working();
    const answer = await bucky("show_card", { ability: "coding", card: "change-ready", data: READY });
    const [card] = await shown();
    expect(answer).toEqual({ ok: true, text: `Shown as card ${card!.id}. Change it with update_card; close it with an outcome: changes-asked, closed.` });
    expect(card).toEqual({ id: card!.id, ability: "coding", card: "change-ready", data: { ...READY, preview: null, shots: null, head: null, additions: null, deletions: null }, state: "open", outcome: null });
    expect(card!.id).toMatch(/^a:[0-9a-f-]{36}$/);
  });

  it("runs follow-ups once in a PR conversation and settles the latest card on merge", async () => {
    const { box } = await working();
    const deskBot = desk(env);
    const event = { repo: READY.repo, number: READY.number, head: "a".repeat(40) };
    const repair = { ...event, type: "repair" as const, id: "delivery", reasons: ["failed CI", "review feedback"] };
    expect(await deskBot.coding("other", repair)).toBe(false);
    await bucky("show_card", { ability: "coding", card: "change-ready", data: READY });
    await bucky("show_card", { ability: "coding", card: "change-ready", data: { ...READY, head: event.head } });
    expect((await shown()).map(c => c.outcome)).toEqual(["Updated", null]);
    for (const id of ["delivery", "delivery"]) expect(await deskBot.coding("brew-site", { ...repair, id })).toBe(true);
    expect(await deskBot.coding("brew-site", { ...repair, id: "comment" })).toBe("busy");
    expect(await deskBot.coding("brew-site", { ...event, type: "active" })).toBe("busy");
    const first = `e:brew-site:coding:${READY.repo}#${READY.number}:${event.head}:delivery`;
    const { session } = (await rows("SELECT session FROM turns WHERE id = ?", first))[0]!;
    await box.durable({ t: "accepted", turn: first });
    await box.durable({ t: "started", turn: first, session, at: now() });
    await box.durable({ t: "finished", turn: first, outcome: { kind: "done" }, reply: "Fixed.", usage: null, at: now() });
    expect(await deskBot.coding("brew-site", { ...event, type: "active" })).toBe(true);
    expect(await deskBot.coding("brew-site", { ...repair, id: "comment" })).toBe(true);
    const turns = await rows("SELECT text, session FROM turns WHERE id GLOB 'e:*:coding:*'");
    expect(turns).toHaveLength(2);
    expect(turns[0]!.session).toEqual(turns[1]!.session);
    expect(turns[0]!.text).toContain(READY.url);
    expect(turns[0]!.text).toContain(event.head);
    expect(box.turns().some(t => t.session.id === turns[0]!.session)).toBe(true);
    expect(await deskBot.coding("brew-site", { ...event, type: "merged" })).toBe(true);
    expect((await shown()).map(c => c.outcome)).toEqual(["Updated", "Merged"]);
  });

  it("blocks a historical card while its ability is off, then allows it in the same conversation", async () => {
    await working();
    await bucky("show_card", { ability: "coding", card: "change-ready", data: READY });
    const id = (await shown())[0]!.id;
    const toggle = async (enabled: boolean) => {
      const path = "/v1/client/bots/brew-site/info";
      const { rev } = await (await call(path, { session: "cs_phone" })).json() as { rev: number };
      const change = { op: "put", item: { kind: "ability", key: "coding", body: { enabled } } };
      expect((await call(path, { session: "cs_phone", method: "POST", body: JSON.stringify({ request: crypto.randomUUID(), base: rev, change }) })).status).toBe(200);
    };
    await toggle(false);
    expect((await bucky("show_card", { ability: "coding", card: "change-ready", data: READY })).ok).toBe(false);
    expect(await (await press(id, "bucky.resolve", { resolve: "closed" })).json()).toEqual({ error: "That ability is off." });
    await toggle(true);
    expect((await press(id, "bucky.resolve", { resolve: "closed" })).status).toBe(200);
  });

  it("refuses an ability the bot does not have, Bucky's own cards, a card the ability lacks, and data that does not fit", async () => {
    await working();
    expect(await bucky("show_card", { ability: "design", card: "x", data: {} })).toEqual({ ok: false, text: "Show only cards of an ability this bot has: coding." });
    expect(await bucky("show_card", { ability: "bucky", card: "question", data: { question: "?" } })).toEqual({ ok: false, text: "Show only cards of an ability this bot has: coding." });
    expect(await bucky("show_card", { ability: "coding", card: "nope", data: {} })).toEqual({ ok: false, text: "Coding has no card named nope. Its cards: change-ready." });
    expect(await bucky("show_card", { ability: "coding", card: "change-ready", data: { ...READY, number: "twelve" } })).toEqual({ ok: false, text: "data.number is not a valid number." });
    expect(await bucky("show_card", { ability: "coding", card: "change-ready", data: { repo: "cychien/brew-site" } })).toEqual({ ok: false, text: "data.number is required." });
    expect(await bucky("show_card", { ability: "coding", card: "change-ready", data: { ...READY, colour: "blue" } })).toEqual({ ok: false, text: "The card has no field named colour." });
    expect(await shown()).toEqual([]);
  });

  it("update_card changes an open card's data and closes it with one of its outcomes, once", async () => {
    await working();
    await bucky("show_card", { ability: "coding", card: "change-ready", data: READY });
    const id = (await shown())[0]!.id;
    expect(await bucky("update_card", { card: id, data: { preview: "https://pr-12.preview.example" } })).toEqual({ ok: true, text: `Card ${id} updated.` });
    expect((await shown())[0]!.data).toMatchObject({ title: "Make the hero blue", preview: "https://pr-12.preview.example" });
    expect(await bucky("update_card", { card: id, outcome: "shipped" })).toEqual({ ok: false, text: "shipped is not one of this card's outcomes: changes-asked, closed." });
    expect(await bucky("update_card", { card: id, outcome: "closed" })).toEqual({ ok: true, text: `Card ${id} updated.` });
    expect((await shown())[0]).toMatchObject({ state: "closed", outcome: "Closed" });
    expect(await bucky("update_card", { card: id, outcome: "closed" })).toEqual({ ok: false, text: `Card ${id} is closed already.` });
    expect(await bucky("update_card", { card: "a:nope" })).toEqual({ ok: false, text: "There is no card a:nope of yours in this chat." });
  });
});

describe("the owner's buttons", () => {
  it("directs approval to GitHub, including legacy buttons and forged outcomes", async () => {
    await working();
    await gateway().signOwnerIn("cychien");
    const head = "a".repeat(40);
    const data = { ...READY, head, additions: 9, deletions: 14 };
    await bucky("show_card", { ability: "coding", card: "change-ready", data });
    const id = (await shown())[0]!.id;
    for (const commit of [head, undefined]) {
      const res = await press(id, "bucky.connector", { connector: "github", op: "approve", repo: READY.repo, number: READY.number, head: commit });
      expect(res.status).toBe(400);
    }
    expect((await press(id, "approved")).status).toBe(400);
    expect((await press(id, "bucky.resolve", { resolve: "approved" })).status).toBe(400);
    expect((await press(id, "bucky.resolve", { resolve: "dismissed" })).status).toBe(400);
    expect((await bucky("update_card", { card: id, outcome: "approved" })).ok).toBe(false);
    expect((await shown())[0]).toMatchObject({ state: "open", data });
  });

  it("resolve closes the card with one of its outcomes, and tells the bot once its session is idle", async () => {
    const { box, session } = await working();
    await bucky("show_card", { ability: "coding", card: "change-ready", data: READY });
    const id = (await shown())[0]!.id;
    await box.durable({ t: "finished", turn: "c:c1", outcome: { kind: "done" }, reply: "It waits for you.", usage: null, at: now() });

    expect(await (await press(id, "bucky.resolve", { resolve: "merged" })).json()).toEqual({ error: "A Pull request cannot end as merged." });
    expect((await press(id, "bucky.resolve", { resolve: "changes-asked", note: "Make it darker" })).status).toBe(200);
    expect((await shown())[0]).toMatchObject({ state: "closed", outcome: "Changes asked: Make it darker" });
    expect(box.turns().at(-1)).toMatchObject({ turn: `card:${id}:changes-asked`, session: { id: session }, text: `[bot] The owner closed the Pull request card ${id} as changes-asked: Make it darker` });
    expect(await (await press(id, "bucky.resolve", { resolve: "closed" })).json()).toEqual({ error: "That card is closed already." });
  });

  it("honors Undo on an older change card and refuses it on unrelated cards", async () => {
    await working();
    await bucky("change_setting", { change: { op: "put", item: { kind: "profile", key: "", body: { name: "brew-site", job: "Cheerful." } } } });
    const version = Number((await rows("SELECT id FROM config_versions WHERE kind = 'profile' ORDER BY id DESC LIMIT 1"))[0]!.id);
    const card = { id: `v:${version}`, ability: "bucky", card: "change", data: { title: "Changed role", detail: "Cheerful.", version, pending: false }, state: "open", outcome: null };
    await rows("INSERT INTO chat_messages (bot, tab, role, text, card, card_id, at) VALUES ('brew-site', 'main:brew-site', 'card', '', ?, ?, 0)", JSON.stringify(card), card.id);
    expect((await press(card.id, "bucky.undo", { undo: version })).status).toBe(200);
    expect((await shown())[0]).toMatchObject({ state: "closed", outcome: "Undone" });

    await bucky("show_card", { ability: "coding", card: "change-ready", data: READY });
    const ready = (await shown())[1]!;
    expect(await (await press(ready.id, "bucky.undo", { undo: 1 })).json()).toEqual({ error: "That card does not change a setting." });
    expect(await (await press("a:none", "bucky.resolve", { resolve: "closed" })).json()).toEqual({ error: "That card is not in this chat." });
    expect((await call(`/v1/client/cards/${ready.id}`, { method: "POST", body: "{}" })).status).toBe(401);
  });
});

describe("a card stored before abilities drew cards", () => {
  it("reads as today's: a question, a change, a review as Coding's change-ready, and an approval as the line it said", () => {
    expect(storedCard({ id: "q:1", kind: "question", title: "Question", detail: "Which one?", state: "open", outcome: null, links: [], options: ["A", "B"], multi: true })).toEqual({
      id: "q:1", ability: "bucky", card: "question", data: { question: "Which one?", options: ["A", "B"], multi: true }, state: "open", outcome: null,
    });
    expect(storedCard({ id: "v:7", kind: "change", title: "Changed soul", detail: "Calm.", state: "closed", outcome: "Undone", links: [], change: { id: 7 } })).toEqual({
      id: "v:7", ability: "bucky", card: "change", data: { title: "Changed role", detail: "Calm.", version: 7, pending: false }, state: "closed", outcome: "Undone",
    });
    const previous = { id: "v:8", ability: "bucky", card: "change", data: { title: "Changed instructions", version: 8 }, state: "open", outcome: null };
    expect(storedCard(previous)).toEqual({ ...previous, data: { title: "Changed role", version: 8 } });
    expect(
      storedCard({ id: "review:cychien/brew-site#12", kind: "review", title: "Review cychien/brew-site#12", detail: "Make the hero blue", state: "open", outcome: null, links: [{ label: "Preview", url: "https://p" }, { label: "Pull request", url: "https://github.com/cychien/brew-site/pull/12" }] }),
    ).toEqual({
      id: "review:cychien/brew-site#12", ability: "coding", card: "change-ready",
      data: { repo: "cychien/brew-site", number: 12, title: "Make the hero blue", summary: "Make the hero blue", url: "https://github.com/cychien/brew-site/pull/12", preview: "https://p" },
      state: "open", outcome: null,
    });
    expect(storedCard({ id: "t_1", kind: "ticket", title: "Approve a paid call?", detail: "dfs.kw · $0.09", state: "approved", outcome: "Approved", links: [] })).toEqual({ note: "Approve a paid call?: dfs.kw · $0.09 (Approved)" });
  });

  it("is served as a note when it was an approval, and settles like any card when it was a review", async () => {
    await Box.connect("bot-brew", { caps: ["config"], repos: ["cychien/brew-site"] });
    await withCoding();
    await runInDurableObject(desk(env), (_, state) => {
      const add = (card: Record<string, unknown>) =>
        state.storage.sql.exec("INSERT INTO chat_messages (bot, tab, role, text, card, card_id, at) VALUES ('brew-site', 'main:brew-site', 'card', '', ?, ?, 0)", JSON.stringify(card), card.id);
      add({ id: "t_1", kind: "ticket", title: "Approve a paid call?", detail: "dfs.kw · $0.09", state: "open", outcome: null, links: [] });
      add({ id: "review:cychien/brew-site#12", kind: "review", title: "Review cychien/brew-site#12", detail: "Make the hero blue", state: "open", outcome: null, links: [{ label: "Pull request", url: "https://github.com/cychien/brew-site/pull/12" }] });
    });
    const history = await (await call("/v1/client/bots/brew-site/messages", { session: "cs_phone" })).json<{ messages: { role: string; text: string; card: CardView | null }[] }>();
    const old = history.messages.filter((m) => m.text.startsWith("Approve a paid call") || m.card);
    expect(old.map((m) => [m.role, m.text, m.card?.card ?? null])).toEqual([["note", "Approve a paid call?: dfs.kw · $0.09", null], ["card", "", "change-ready"]]);

    await desk(env).landReview([{ repo: "cychien/brew-site", number: 12, title: "Make the hero blue", url: "https://github.com/cychien/brew-site/pull/12", preview: null, state: "merged" }]);
    expect((await shown()).at(-1)).toMatchObject({ ability: "coding", card: "change-ready", state: "closed", outcome: "Merged" });
  });
});
