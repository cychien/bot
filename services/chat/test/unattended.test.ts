// Work the owner leaves to the bot with /auto: which turns it covers, what the bot's box is told, how repairs of its
// pull request go on, and the one time the owner hears of it.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposerOffers } from "../src/abilities";
import type { CardView } from "../src/clientwire";
import { desk } from "../src/desk";
import type { DeskFrame } from "../src/wire";
import { Box, type Device, type World, bucky, call, device, fakeWorld, now, reset, rows, settle, tick, withCoding } from "./harness";
import { subscriber } from "./push";

const BOT = "brew-site";
const MAIN = `main:${BOT}`;
const PR = { repo: "cychien/brew-site", number: 12 };
const READY = { ...PR, title: "Make the hero blue", summary: "The hero is blue now.", url: "https://github.com/cychien/brew-site/pull/12" };
const HEAD = "a".repeat(40);
const CAPS = ["config", "steer", "unattended"];
const DONE = { kind: "done" as const };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let world: World;
let box: Box;
let phone: Device;
let read: (body: Uint8Array) => Promise<string>;

async function connect(caps: string[] = CAPS): Promise<void> {
  box = await Box.connect("bot-brew", { caps, repos: [PR.repo] });
  await withCoding();
  const sync = box.received.filter((f) => f.t === "sync").at(-1)!;
  await box.send({ t: "synced", rev: sync.rev, ok: true, detail: null });
}

beforeEach(async () => {
  await reset();
  world = fakeWorld();
  const { sub, read: open } = await subscriber("https://push.example/phone");
  read = open;
  await desk(env).subscribe(sub, { device: "phone", session: "s_phone" });
  phone = await device();
});

afterEach(() => {
  vi.restoreAllMocks();
});

let sent = 0;
async function say(text: string, tab: string | null = null): Promise<string> {
  const clientId = `m${++sent}`;
  await phone.send({ t: "send", bot: BOT, tab, clientId, text });
  return `c:${clientId}`;
}

async function begin(turn: string): Promise<void> {
  const [row] = await rows("SELECT session FROM turns WHERE id = ?", turn);
  await box.durable({ t: "accepted", turn });
  await box.durable({ t: "started", turn, session: row!.session, at: now() });
}

async function end(turn: string, reply = "Done.", outcome: Record<string, unknown> = DONE): Promise<void> {
  await box.durable({ t: "finished", turn, outcome, reply, usage: null, at: now() });
  await settle();
}

async function run(text: string, tab: string | null = null): Promise<string> {
  const turn = await say(text, tab);
  await begin(turn);
  await end(turn);
  return turn;
}

async function own(session: string): Promise<string> {
  const turn = `own:${crypto.randomUUID()}`;
  await box.durable({ t: "started", turn, session, at: now(), own: true });
  return turn;
}

const frame = (turn: string) => box.turns().find((t) => t.turn === turn)!;
const mark = async (turn: string) => (await rows("SELECT unattended FROM turns WHERE id = ?", turn))[0]!.unattended;
const cards = async (): Promise<CardView[]> => (await rows("SELECT card FROM chat_messages WHERE role = 'card' ORDER BY id")).map((r) => JSON.parse(String(r.card)));
const notes = async () => (await rows("SELECT tab, text, inbox FROM chat_messages WHERE role = 'note' ORDER BY id")).map((r) => [r.tab, r.text, r.inbox]);
const pushed = () => Promise.all(world.pushes.map(async (p) => JSON.parse(await read(p.body)).body as string));
const composer = async () => (await call(`/v1/client/bots/${BOT}/composer`, { session: "cs_phone" })).json<ComposerOffers>();

type Row = Record<"id" | "session" | "text" | "state", string> & { unattended: string | null };
const taken = async () => (await rows("SELECT id, session, text, unattended, state FROM turns WHERE id GLOB 'again:*' ORDER BY rowid")) as Row[];

describe("which work the owner leaves to the bot", () => {
  it.each([
    ["/auto make the hero blue", "/auto make the hero blue", true],
    ["make the hero blue /auto", "/auto make the hero blue", true],
    ["把首圖改成藍色，/auto 謝謝", "/auto 把首圖改成藍色， 謝謝", true],
    ["/feature add a price page /auto", "/auto /feature add a price page", true],
    ["add a price page /feature /auto", "/auto /feature add a price page", true],
    ["/auto", "/auto", true],
    ["/auto off", "/auto off", false],
    ["wait for me from here on /auto off", "/auto off wait for me from here on", false],
    ["/auto offline mode", "/auto offline mode", true],
    ["what does `/auto` do?", "what does `/auto` do?", false],
    ["look at src/auto please", "look at src/auto please", false],
    ["make the hero blue", "make the hero blue", false],
  ])("%s", async (text, boxText, unattended) => {
    await connect();
    const turn = await run(text);
    expect(frame(turn).text).toBe(boxText);
    expect(frame(turn).unattended).toBe(unattended || undefined);
    expect(await mark(turn)).toBe(unattended ? turn : null);
    expect(phone.lines(BOT).filter(([role]) => role === "owner")).toEqual([["owner", text]]);
  });

  it("offers /auto only on a box that knows it, and gives up the name to a skill of the owner's", async () => {
    const offered = async () => (await composer()).skills.map((s) => s.name).filter((name) => name === "auto");
    const packaged = async () =>
      (await (await call("/v1/box/config", { headers: { authorization: "Bearer bot-brew" }, origin: null })).json<{ abilities: { skills: { use: string }[] }[] }>())
        .abilities[0]!.skills.filter((s) => s.use === "./skills/auto").length;
    await connect(["config", "steer"]);
    expect([await offered(), await packaged()]).toEqual([[], 0]);
    expect(await mark(await run("/auto make the hero blue"))).toBeNull();

    await connect();
    expect([await offered(), await packaged()]).toEqual([["auto"], 1]);
    expect(await mark(await run("/auto make it green"))).not.toBeNull();

    const path = `/v1/client/bots/${BOT}/info`;
    const { rev } = await (await call(path, { session: "cs_phone" })).json<{ rev: number }>();
    const change = { op: "put", item: { kind: "skill", key: "auto", body: { description: "Cars", files: [{ path: "SKILL.md", text: "---\ndescription: Cars\n---\nCars." }] } } };
    expect((await call(path, { session: "cs_phone", method: "POST", body: JSON.stringify({ request: crypto.randomUUID(), base: rev, change }) })).status).toBe(200);
    expect(await mark(await run("/auto which car?"))).toBeNull();
  });

  it("covers what the bot starts itself and the answers to what it left open, and ends with the owner's next request", async () => {
    await connect();
    const first = await say("/auto make the hero blue");
    const session = frame(first).session.id;
    await begin(first);
    await box.durable({ t: "ask", turn: first, question: "Sign in to Vercel", options: ["Done"], multi: false });
    await end(first);
    const later = await own(session);
    expect(await mark(later)).toBe(first);
    await end(later);

    const answer = await run("Done");
    expect([frame(answer).unattended, await mark(answer)]).toEqual([true, first]);
    const again = await own(session);
    await box.durable({ t: "notify", turn: again, text: "Add the API key, then tell me." });
    await end(again);
    expect(await mark(await run("Added"))).toBe(first);
    const next = await run("What colour is it now?");
    expect([frame(next).unattended, await mark(next)]).toEqual([undefined, null]);
    expect(await mark(await own(session))).toBeNull();
  });

  it("changes hands within a turn once the bot read the message", async () => {
    await connect();
    const steers = () => box.received.filter((f): f is Extract<DeskFrame, { t: "steer" }> => f.t === "steer").map((f) => [f.turn, f.text, f.unattended]);
    const first = await say("make the hero blue");
    const session = frame(first).session.id;
    const heard = (turn: string) => box.durable({ t: "steered", turn, target: first, session, at: now() });
    await begin(first);
    const over = await say("finish it yourself /auto");
    expect(steers()).toEqual([[over, "/auto finish it yourself", true]]);
    expect(await mark(first)).toBeNull();
    await heard(over);
    expect(await mark(first)).toBe(over);
    expect(await desk(env).unattended(BOT, session)).toBe(over);

    const plain = await say("and darker");
    await heard(plain);
    expect(await mark(first)).toBe(over);

    const back = await say("/auto off");
    await heard(back);
    expect(steers().slice(1)).toEqual([[plain, "and darker", undefined], [back, "/auto off", false]]);
    expect(await mark(first)).toBeNull();
    expect(await desk(env).unattended(BOT, session)).toBeNull();
  });

  it("tells the gateway about one conversation of one bot", async () => {
    await connect();
    await phone.send({ t: "tab", op: "open", bot: BOT, tab: "other" });
    const [auto, plain] = [await run("/auto make the hero blue"), await run("read the logs", "other")];
    expect(await desk(env).unattended(BOT, frame(auto).session.id)).toBe(auto);
    expect(await desk(env).unattended(BOT, frame(plain).session.id)).toBeNull();
    expect(await desk(env).unattended("other", frame(auto).session.id)).toBeNull();
    expect(await desk(env).unattended(BOT, crypto.randomUUID())).toBeNull();
  });
});

describe("work that something cut short", () => {
  it("takes up a low-memory turn once with a smaller workload and reports a second failure", async () => {
    await connect();
    const asked = await say("/auto test the changes");
    const failure = { kind: "error", reason: "memory", message: "The computer was running low on memory." };
    await begin(asked);
    await end(asked, "", failure);
    const [next] = await taken();
    expect(frame(next!.id).text).toMatch(/low memory.*still running.*one worker/);
    expect(await pushed()).toEqual([]);
    await begin(next!.id);
    await end(next!.id, "", failure);
    expect(await taken()).toHaveLength(1);
    expect(await pushed()).toHaveLength(1);
  });

  it("goes on by itself once the usage limit is over, and tells the owner only its end", async () => {
    await connect();
    const asked = await say("/auto make the hero blue");
    await begin(asked);
    await tick(MINUTE);
    await end(asked, "", { kind: "limited", until: now() + HOUR });
    const [next, ...more] = await taken();
    expect(more).toEqual([]);
    expect(next).toMatchObject({ session: frame(asked).session.id, unattended: asked, state: "queued" });
    expect(next!.text).toMatch(/cut short by the usage limit, which is over now\. .* go on with it/);
    expect(box.turns()).toHaveLength(1);
    await tick(HOUR);
    expect(frame(next!.id)).toMatchObject({ text: next!.text, unattended: true });
    expect(await pushed()).toEqual([]);
    await begin(next!.id);
    await end(next!.id, "The hero is blue.");
    await tick(MINUTE);
    expect(await taken()).toHaveLength(1);
    expect(await pushed()).toEqual(["Finished: The hero is blue."]);
  });

  it("goes on after an error or a lost machine, and reaches the owner once it keeps failing", async () => {
    await connect();
    const asked = await say("/auto make the hero blue");
    await begin(asked);
    await end(asked, "", { kind: "interrupted" });
    const fail = async (n: number) => {
      const turn = (await taken())[n]!.id;
      expect(frame(turn).unattended).toBe(true);
      await begin(turn);
      await end(turn, "", { kind: "error", message: "The model was away." });
    };
    await fail(0);
    await fail(1);
    expect(await pushed()).toEqual([]);
    await fail(2);
    expect(await taken()).toHaveLength(3);
    expect(await pushed()).toHaveLength(1);
  });

  it("starts counting anew after a turn that ended well", async () => {
    await connect();
    const asked = await say("/auto make the hero blue");
    await begin(asked);
    await end(asked, "", { kind: "error", message: "The model was away." });
    const [first] = await taken();
    await begin(first!.id);
    await end(first!.id);
    await end(await own(frame(asked).session.id), "", { kind: "error", message: "The model was away." });
    expect((await taken()).map((t) => t.id.split(":")[1])).toEqual(["1", "1"]);
  });

  it("stays with the owner when they stopped it or never left it to the bot", async () => {
    await connect();
    const asked = await say("/auto make the hero blue");
    await begin(asked);
    await end(asked, "", { kind: "stopped" });
    const plain = await say("make it green");
    await begin(plain);
    await end(plain, "", { kind: "error", message: "The model was away." });
    expect(await taken()).toEqual([]);
    expect(await pushed()).toHaveLength(1);
  });

  it("is the bot's again once the owner lets it go on after their Stop", async () => {
    await connect();
    const asked = await say("/auto make the hero blue");
    await begin(asked);
    await end(asked, "", { kind: "stopped" });
    await phone.send({ t: "retry", bot: BOT, turn: asked });
    const [next] = await taken();
    expect(next).toMatchObject({ unattended: asked, state: "sent" });
    expect(next!.text).toMatch(/stopped your last turn.*left to you with \/auto/);
    expect(frame(next!.id).unattended).toBe(true);
    await begin(next!.id);
    await end(next!.id, "", { kind: "error", message: "The model was away." });
    expect(await taken()).toHaveLength(2);
  });
});

describe("the pull request of that work", () => {
  const repair = (id: string, extra: object = {}) => ({ ...PR, head: HEAD, type: "repair" as const, id, reasons: ["failed CI"], ...extra });
  const news = (event: object) => desk(env).coding(BOT, { ...PR, head: HEAD, ...event } as Parameters<ReturnType<typeof desk>["coding"]>[1]);
  const repairs = () => rows("SELECT t.id, t.text, t.unattended, s.tab FROM turns t JOIN sessions s ON s.id = t.session WHERE t.id GLOB 'e:*:coding:*' ORDER BY t.rowid");

  /** The owner leaves a change to the bot in a side conversation, which publishes it. */
  async function published(request = "/auto make the hero blue"): Promise<string> {
    await connect();
    await phone.send({ t: "tab", op: "open", bot: BOT, tab: "side" });
    const turn = await say(request, "side");
    await begin(turn);
    await bucky(turn, "show_card", { ability: "coding", card: "change-ready", data: { ...READY, head: HEAD } });
    await end(turn);
    return turn;
  }

  it("is repaired in one conversation that decides for itself, and says when the last repair changed nothing", async () => {
    const asked = await published();
    expect(await news(repair("one", { unattended: asked }))).toBe(true);
    const [first] = await repairs();
    expect(first).toMatchObject({ unattended: asked });
    expect(first!.text).toMatch(/left this PR to you with \/auto and counts on it to merge/);
    expect(first!.text).not.toMatch(/last repair/);
    expect(frame(String(first!.id)).unattended).toBe(true);

    expect(await news(repair("two", { unattended: asked }))).toBe("busy");
    await begin(String(first!.id));
    expect(await news({ type: "active" })).toBe("busy");
    await end(String(first!.id));
    expect(await news({ type: "active" })).toBe(true);
    expect(await news(repair("one", { unattended: asked }))).toBe(true);
    expect(await repairs()).toHaveLength(1);

    expect(await news(repair("two", { unattended: asked }))).toBe(true);
    const second = (await repairs())[1]!;
    expect(second.text).toMatch(/Your last repair left this commit as it was/);
    expect(second.tab).toBe(first!.tab);
    await begin(String(second.id));
    await end(String(second.id), "", { kind: "error", message: "The model was away." });
    expect(await news(repair("three", { unattended: asked }))).toBe("busy");
    const [again] = await taken();
    expect(again!.session).toBe(frame(String(second.id)).session.id);
    await begin(again!.id);
    await end(again!.id);
    expect(await news(repair("four", { head: "b".repeat(40) }))).toBe(true);
    const plain = (await repairs())[2]!;
    expect(plain.unattended).toBeNull();
    expect(plain.text).not.toMatch(/\/auto|last repair/);
  });

  it.each([
    ["the owner left to the bot", "/auto 把首圖改成藍色，不要動文案"],
    ["the owner reviews", "把首圖改成藍色，不要動文案"],
  ])("starts the repair of work %s from what they said where they asked", async (_, request) => {
    const asked = await published(request);
    await phone.send({ t: "tab", op: "open", bot: BOT, tab: "other" });
    await run("read the logs", "other");
    const unattended = request.startsWith("/auto") ? { unattended: asked } : {};
    await news(repair("one", unattended));
    const [first] = await repairs();
    const { handoff } = frame(String(first!.id));
    expect(handoff).toMatchObject({ kind: "seed", beside: true });
    expect(handoff!.messages.map((m) => [m.role, m.text.replace(/^\[.*?\] /, "")])).toEqual([["owner", request], ["bot", "Done."]]);
    await begin(String(first!.id));
    expect((await bucky(String(first!.id), "read_conversation", {})).text).toContain("不要動文案");
    await end(String(first!.id));

    await news(repair("two", unattended));
    expect(frame(String((await repairs())[1]!.id)).handoff).toBeUndefined();
  });

  const inSide = async () => (await rows("SELECT role, text, inbox, run FROM chat_messages WHERE tab = 'side' AND role != 'card' ORDER BY id")).map((r) => ({
    role: r.role, text: r.text, inbox: r.inbox, run: r.run === null ? null : JSON.parse(String(r.run)),
  }));

  it("tells the owner where they asked what a repair did, as it merges with nobody looking", async () => {
    const asked = await published();
    await news(repair("one", { unattended: asked }));
    const [first] = await repairs();
    await begin(String(first!.id));
    const did = "The hero is teal, not blue, as main had changed it too.";
    await end(String(first!.id), did);
    await news({ type: "merged", unattended: asked });
    expect((await inSide()).slice(2)).toEqual([
      { role: "bot", text: did, inbox: null, run: expect.objectContaining({ title: "cychien/brew-site#12", tab: first!.tab }) },
      { role: "note", text: "cychien/brew-site#12 merged", inbox: "finished", run: null },
    ]);

    const next = await say("keep it teal", "side");
    const [told] = frame(next).handoff!.messages;
    expect(told!.text).toMatch(/^\[Result of your repair "cychien\/brew-site#12" \(.+\), which ran beside this conversation\.\]\n/);
    expect(told!.text).toContain(did);
  });

  it("keeps a repair in its own conversation when the owner reviews the pull request, or deleted the one that asked", async () => {
    await published("make the hero blue");
    await news(repair("one"));
    const [first] = await repairs();
    await begin(String(first!.id));
    await end(String(first!.id), "The test waits for the image now.");
    expect((await inSide()).map((m) => m.text)).toEqual(["make the hero blue", "Done."]);

    const asked = await run("/auto make the hero blue", "side");
    await news(repair("two", { unattended: asked, head: "b".repeat(40) }));
    const second = (await repairs()).at(-1)!;
    await begin(String(second.id));
    await phone.send({ t: "tab", op: "delete", bot: BOT, tab: "side" });
    await end(String(second.id), "The test waits for the image now.");
    expect(await inSide()).toEqual([]);
    expect(await rows("SELECT 1 FROM chat_messages WHERE tab = ? AND text LIKE 'The test waits%'", second.tab)).toHaveLength(2);
  });

  it("starts a repair with nothing to go by once the owner deleted the conversation that asked", async () => {
    const asked = await published();
    await phone.send({ t: "tab", op: "delete", bot: BOT, tab: "side" });
    expect(await news(repair("one", { unattended: asked }))).toBe(true);
    expect(frame(String((await repairs())[0]!.id)).handoff).toBeUndefined();
  });

  it.each([
    ["the owner stopped it", async (turn: string) => { await end(turn, "", { kind: "stopped" }); }],
    ["it told the owner what only they can give", async (turn: string) => { await box.durable({ t: "notify", turn, text: "Add the API key." }); await end(turn); }],
    ["the owner deleted its conversation", async (turn: string, tab: string) => { await end(turn); await phone.send({ t: "tab", op: "delete", bot: BOT, tab }); }],
  ])("is not repaired again on the same commit once %s, though feedback and a new commit start over", async (_, leave) => {
    const asked = await published();
    await news(repair("one", { unattended: asked }));
    const [first] = await repairs();
    await begin(String(first!.id));
    await leave(String(first!.id), String(first!.tab));
    expect(await news(repair("two", { unattended: asked }))).toBe(false);
    expect(await news(repair("comment", { unattended: asked, reasons: ["review feedback"] }))).toBe(true);
    const comment = (await repairs()).at(-1)!;
    await begin(String(comment.id));
    await end(String(comment.id));
    expect(await news(repair("one", { unattended: asked, head: "b".repeat(40) }))).toBe(true);
  });

  it("waits with its repairs for the usage limit to end", async () => {
    const asked = await published();
    await phone.send({ t: "tab", op: "open", bot: BOT, tab: "other" });
    const plain = await say("read the logs", "other");
    await begin(plain);
    await end(plain, "", { kind: "limited", until: now() + HOUR });
    expect(await news({ type: "active" })).toBe(true);
    expect(await news(repair("one", { unattended: asked }))).toBe("busy");
    expect(await repairs()).toEqual([]);
    await tick(HOUR);
    expect(await news(repair("one", { unattended: asked }))).toBe(true);
  });

  it("tells the owner once, where they asked, when it merged", async () => {
    const asked = await published();
    await tick(MINUTE);
    expect(await pushed()).toEqual([]);
    expect(await news({ type: "merged", unattended: asked })).toBe(true);
    await tick(MINUTE);
    expect(await pushed()).toEqual(["Finished: cychien/brew-site#12 merged"]);
    expect(await notes()).toEqual([["side", "cychien/brew-site#12 merged", "finished"]]);
    expect((await cards()).map((c) => c.outcome)).toEqual(["Merged"]);
  });

  it("keeps the news of a merge until the turn that asked has said its last word, and tells it once", async () => {
    await connect();
    const asked = await say("/auto make the hero blue");
    await begin(asked);
    await bucky(asked, "show_card", { ability: "coding", card: "change-ready", data: { ...READY, head: HEAD } });
    await tick(MINUTE);
    expect(await news({ type: "merged", unattended: asked })).toBe("busy");
    expect((await cards()).map((c) => c.outcome)).toEqual(["Merged"]);
    expect(await notes()).toEqual([]);
    await end(asked, "It merges once the checks pass.");
    await tick(MINUTE);
    expect(await pushed()).toEqual([]);

    expect(await news({ type: "merged", unattended: asked })).toBe(true);
    await tick(MINUTE);
    expect(await pushed()).toEqual(["Finished: cychien/brew-site#12 merged"]);
    expect((await rows("SELECT text FROM chat_messages WHERE role != 'card' ORDER BY id")).map((r) => r.text)).toEqual([
      "/auto make the hero blue", "It merges once the checks pass.", "cychien/brew-site#12 merged",
    ]);
  });

  it("keeps the news of a merge until a repair has said its last word, but not for work that has yet to start", async () => {
    const asked = await published();
    await news(repair("one", { unattended: asked }));
    const id = String((await repairs())[0]!.id);
    await begin(id);
    expect(await news({ type: "merged", unattended: asked })).toBe("busy");
    await end(id, "The test waits for the image now.");
    expect(await news({ type: "merged", unattended: asked })).toBe(true);
    expect((await inSide()).slice(-2).map((m) => m.text)).toEqual(["The test waits for the image now.", "cychien/brew-site#12 merged"]);

    const next = await run("/auto make the footer blue", "side");
    await rows("UPDATE turns SET state = 'queued' WHERE id = ?", next);
    expect(await news({ type: "merged", number: 13, unattended: next })).toBe(true);
  });

  it("tells the owner where they asked what it waits for, each reason once a commit", async () => {
    const asked = await published();
    await news({ type: "blocked", reason: "failed CI after 10 repairs", unattended: asked });
    await tick(0);
    expect(await notes()).toEqual([["side", "cychien/brew-site#12 · failed CI after 10 repairs", "blocked"]]);
    expect(await pushed()).toEqual(["cychien/brew-site#12 · failed CI after 10 repairs"]);
    expect(await mark(await run("try once more", "side"))).toBe(asked);
  });

  it("says why one waits for their approval beside the card that asks for it, and asks itself only without one", async () => {
    await connect();
    const asked = await say("/auto require the lint check");
    await begin(asked);
    const waits = { type: "blocked", reason: "waits for your approval: .github/land.json decides what can merge here", approval: true, unattended: asked };
    expect(await news(waits)).toBe("busy");
    await bucky(asked, "show_card", { ability: "coding", card: "change-ready", data: { ...READY, head: "b".repeat(40) } });
    await end(asked);
    expect(await news(waits)).toBe(true);
    await tick(0);
    expect(await notes()).toEqual([[MAIN, `cychien/brew-site#12 · ${waits.reason}`, null]]);
    expect(await pushed()).toEqual(["Review cychien/brew-site#12: Make the hero blue"]);
    await news({ ...waits, number: 13 });
    await tick(0);
    expect((await pushed())[1]).toBe(`cychien/brew-site#13 · ${waits.reason}`);
  });

  it("says in the bot's chat that a pull request closed whose conversation is gone, and nothing of one that waits for the owner anyway", async () => {
    const asked = await published();
    await phone.send({ t: "tab", op: "delete", bot: BOT, tab: "side" });
    await news({ type: "closed", unattended: asked });
    expect((await notes()).map(([tab, text]) => [tab, text])).toEqual([[MAIN, "cychien/brew-site#12 closed without merging"]]);
    await news({ number: 13, type: "merged" });
    expect(await notes()).toHaveLength(1);
  });
});
