import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuckyAnswer, DeskFrame } from "../src/wire";
import type { Settings } from "../src/config";
import { env } from "cloudflare:test";
import { desk } from "../src/desk";
import { Box, T0, type World, call, device, fakeWorld, finishSilently, inbox, now, reset, rows, tick, watched } from "./harness";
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
const DAY = 86_400_000;
const DUE = T0 + 5 * MINUTE + 1123;
const MAIN = "main:brew-site";

type Turn = Extract<DeskFrame, { t: "turn" }>;
type Phone = Awaited<ReturnType<typeof device>>;

const infoPath = "/v1/client/bots/brew-site/info";
const info = async (): Promise<Settings> => (await call(infoPath, { session: "cs_phone" })).json();
const body = async (key = "morning") => (await info()).items.find((i) => i.kind === "automation" && i.key === key)?.body;

async function owner(change: unknown): Promise<Settings & { error?: string }> {
  const { rev: base } = await info();
  return (await call(infoPath, { session: "cs_phone", method: "POST", body: JSON.stringify({ request: crypto.randomUUID(), base, change }) })).json();
}

async function bucky(turn: string, tool: string, args: unknown): Promise<BuckyAnswer> {
  return (await call("/v1/box/change", { method: "POST", origin: null, headers: { authorization: "Bearer bot-brew" }, body: JSON.stringify({ id: crypto.randomUUID(), turn, tool, args }) })).json();
}

const morning = (extra: Record<string, unknown> = {}, key = "morning") => ({
  op: "put",
  item: { kind: "automation", key, body: { title: "Morning brief", prompt: "Summarize the inbox", trigger: { on: "schedule", cron: "5 1 * * *", timezone: "UTC" }, ...extra } },
});

const set = (turn: string, change: unknown) => bucky(turn, "change_setting", { change });

async function synced(box: Box): Promise<void> {
  const settings = await info();
  if (!settings.synced) await box.send({ t: "synced", rev: settings.rev, ok: true, detail: null });
}

async function start(box: Box, turn = box.turns().at(-1)!): Promise<Turn> {
  await box.durable({ t: "accepted", turn: turn.turn });
  await box.durable({ t: "started", turn: turn.turn, session: turn.session.id, at: now() });
  return turn;
}

async function finish(box: Box, turn: Turn, reply: string, outcome: Record<string, unknown> = { kind: "done" }): Promise<void> {
  await box.durable({ t: "finished", turn: turn.turn, outcome, reply, usage: null, at: now() });
}

let said = 0;
async function say(phone: Phone, box: Box, text: string, tab?: string): Promise<Turn> {
  const clientId = `m${++said}`;
  if (tab) await phone.send({ t: "tab", op: "reopen", bot: "brew-site", tab });
  await phone.send({ t: "send", bot: "brew-site", clientId, text, ...(tab && { tab }) });
  const turn = box.turns().at(-1)!;
  expect(turn.turn).toBe(`c:${clientId}`);
  return start(box, turn);
}

async function asked(change: unknown = morning()) {
  const box = await Box.connect("bot-brew", { caps: ["config", "info", "check"] });
  const phone = await device();
  await phone.send({ t: "hello", since: null, timezone: "UTC" });
  const turn = await say(phone, box, "Every morning at 01:05 UTC, summarize my inbox.");
  const answer = await set(turn.turn, change);
  await watched(phone, () => finish(box, turn, "I will."));
  await synced(box);
  return { box, phone, answer };
}

const chat = () => rows("SELECT role, text, turn, run, inbox FROM chat_messages WHERE tab = ? AND role != 'note' ORDER BY id", MAIN);
const runTab = async (turn: Turn) => String((await rows("SELECT tab FROM sessions WHERE id = ?", turn.session.id))[0]!.tab);

describe("a routine that belongs to a chat", () => {
  it("starts each run from what was said there, and brings only its result back", async () => {
    const { box, phone, answer } = await asked();
    expect(answer.text).toContain("Each run starts from the latest of this chat and posts its result back there.");
    const more = await say(phone, box, "From now on leave newsletters out.");
    await watched(phone, () => finish(box, more, "Noted."));

    await tick(DUE - T0);
    const run = await start(box);
    expect(run.turn).toBe(`r:brew-site:morning:${DUE}`);
    expect(run.handoff).toEqual({
      kind: "seed", beside: true, omitted: 0,
      messages: [
        { role: "owner", text: "[Dec 7, 2093, 01:00] Every morning at 01:05 UTC, summarize my inbox.", at: T0, via: null },
        { role: "bot", text: "[Dec 7, 2093, 01:00] I will.", at: T0, via: "claude" },
        { role: "owner", text: "[Dec 7, 2093, 01:00] From now on leave newsletters out.", at: T0, via: null },
        { role: "bot", text: "[Dec 7, 2093, 01:00] Noted.", at: T0, via: "claude" },
      ],
    });
    expect(run.text).toContain("It belongs to the chat above and runs beside it");
    expect(run.text).not.toContain("It last ran on");
    expect(run.text).toMatch(/\n\nSummarize the inbox$/);
    const tab = await runTab(run);
    expect(tab).not.toBe(MAIN);

    await box.send({ t: "progress", turn: run.turn, steps: [{ kind: "text", text: "Reading 41 mails" }] });
    await finish(box, run, "3 mails need an answer.");
    const told = phone.frames.filter((f) => f.t === "event" && f.kind === "message" && f.message.text === "3 mails need an answer.").map((f) => f.message);
    expect(told.map((m) => [m.tab, m.turn, m.run])).toEqual([[tab, run.turn, undefined], [MAIN, null, { kind: "routine", automation: "morning", title: "Morning brief", tab }]]);
    expect(told[1]!.process).toBeNull();
    expect((await inbox()).items.map((i) => [i.tab, i.title, i.kind])).toEqual([[MAIN, "Morning brief", "routine"]]);

    const next = await say(phone, box, "Which one first?");
    expect(next.handoff).toEqual({
      kind: "delta", omitted: 0,
      messages: [{ role: "bot", text: '[Result of your routine "Morning brief" (Dec 7, 2093, 01:05), which ran beside this conversation.]\n3 mails need an answer.', at: DUE, via: "claude" }],
    });
    await finish(box, next, "Ana's.");
    expect((await say(phone, box, "Thanks.")).handoff).toBeUndefined();
  });

  it("tells the next run when it last ran and what it told", async () => {
    const { box } = await asked();
    await tick(DUE - T0);
    await finish(box, await start(box), "3 mails need an answer.");
    await tick(DAY);
    const run = box.turns().at(-1)!;
    expect(run.turn).toBe(`r:brew-site:morning:${DUE + DAY}`);
    expect(run.text).toContain("It last ran on Dec 7, 2093, 01:05.");
    expect(run.handoff!.messages.at(-1)!.text).toBe('[Result of your routine "Morning brief" (Dec 7, 2093, 01:05), which ran beside this conversation.]\n3 mails need an answer.');
  });

  it("leaves no trace in the chat of a run with nothing to tell", async () => {
    const { box, phone } = await asked();
    const before = await chat();
    await tick(DUE - T0);
    const run = await start(box);
    await finishSilently(run.turn);
    await finish(box, run, "Nothing new.");
    expect(await chat()).toEqual(before);
    expect((await inbox()).items).toEqual([]);
    expect((await say(phone, box, "Anything?")).handoff).toBeUndefined();
  });

  it("leaves the Inbox once the owner opens its chat", async () => {
    const { box, phone } = await asked();
    await tick(DUE - T0);
    await finish(box, await start(box), "3 mails need an answer.");
    const read = async (tab: string) => {
      await phone.send({ t: "focus", bot: "brew-site", tab });
      await phone.send({ t: "hello", since: null });
      return (await inbox()).items.map((i) => i.summary);
    };
    expect(await read("tab-of-another-session")).toEqual(["3 mails need an answer."]);
    expect(await read(MAIN)).toEqual([]);
    expect(phone.events()).toContainEqual(expect.objectContaining({ kind: "inbox", unread: 0 }));
  });

  it("says in the chat that a run failed", async () => {
    const { box, phone } = await asked();
    await tick(DUE - T0);
    await finish(box, await start(box), "", { kind: "error", message: "The model did not answer." });
    expect((await inbox()).items.map((i) => [i.tab, i.title, i.kind])).toEqual([[MAIN, "Morning brief", "error"]]);
    expect((await say(phone, box, "What happened?")).handoff!.messages.map((m) => m.text)).toEqual(['[A run of your routine "Morning brief" (Dec 7, 2093, 01:05) did not finish: The model did not answer.]']);
  });

  it("lets a run read the whole chat, and what follows in its own conversation read that one", async () => {
    const { box, phone } = await asked();
    await tick(DUE - T0);
    const run = await start(box);
    expect((await bucky(run.turn, "read_conversation", {})).text).toContain("Every morning at 01:05 UTC, summarize my inbox.");
    await finish(box, run, "3 mails need an answer.");
    const follow = await say(phone, box, "Open the first.", await runTab(run));
    const own = (await bucky(follow.turn, "read_conversation", {})).text;
    expect(own).toContain("3 mails need an answer.");
    expect(own).not.toContain("summarize my inbox");
  });

  it("brings what came of a question it asked to the chat too, but not what the owner goes on to say there", async () => {
    const { box, phone } = await asked();
    await tick(DUE - T0);
    const run = await start(box);
    const tab = await runTab(run);
    await box.durable({ t: "ask", turn: run.turn, question: "Archive the newsletters?", options: ["Yes", "No"], multi: false, at: now() });
    await finish(box, run, "I asked whether to archive them.");
    await finish(box, await say(phone, box, "Yes", tab), "Archived 12.");
    await finish(box, await say(phone, box, "Which ones?", tab), "These 12.");
    const told = (await chat()).filter((m) => m.run !== null).map((m) => m.text);
    expect(told).toEqual(["I asked whether to archive them.", "Archived 12."]);
  });

  it("brings what came of a connection it asked for to the chat too, whatever the owner said in between", async () => {
    const { box, phone } = await asked();
    await tick(DUE - T0);
    const run = await start(box);
    const tab = await runTab(run);
    const api = { provider: "api", definition: { host: "api.garden.example", auth: "bearer" } };
    expect(await bucky(run.turn, "request_connector", { id: "garden", reason: "Read the soil sensors.", ...api })).toMatchObject({ ok: true });
    await finish(box, run, "I need a key for the sensors.");
    await finish(box, await say(phone, box, "Where do I get one?", tab), "In its settings.");
    const connect = { op: "connect", ...api, operations: ["request"], secret: "garden-key-1" };
    expect((await call("/v1/client/bots/brew-site/connectors/garden", { session: "cs_phone", method: "POST", body: JSON.stringify(connect) })).ok).toBe(true);
    const next = await start(box);
    expect(next).toMatchObject({ turn: expect.stringMatching(/^connected:/), session: { id: run.session.id } });
    expect(next).not.toHaveProperty("handoff");
    await finish(box, next, "The soil is dry.");
    expect((await chat()).filter((m) => m.run !== null).map((m) => m.text)).toEqual(["I need a key for the sensors.", "The soil is dry."]);
  });

  it("lets a run follow up later in its own conversation, and brings that back as well", async () => {
    const { box } = await asked();
    await tick(DUE - T0);
    const run = await start(box);
    const once = morning({ title: "Look again", prompt: "See if Ana wrote", trigger: { on: "once", inMinutes: 10, timezone: "UTC" } }, "again");
    expect((await set(run.turn, once)).ok).toBe(true);
    await finish(box, run, "Ana has not written yet.");
    await synced(box);
    await tick(11 * MINUTE);
    const later = await start(box);
    expect(later.turn).toMatch(/^r:brew-site:again:/);
    expect(later.session.id).toBe(run.session.id);
    expect(later.handoff).toBeUndefined();
    await finish(box, later, "Ana wrote.");
    expect((await chat()).filter((m) => m.run !== null).map((m) => m.text)).toEqual(["Ana has not written yet.", "Ana wrote."]);
  });

  it("carries only the newest results into the chat, however many came", async () => {
    const { box, phone } = await asked();
    for (let day = 0; day < 8; day++) {
      await tick(day ? DAY : DUE - T0);
      await finish(box, await start(box), `Brief ${day + 1}.${day === 7 ? "x".repeat(5000) : ""}`);
    }
    const { handoff } = await say(phone, box, "Sum up the week.");
    expect(handoff!.messages.map((m) => /Brief \d/.exec(m.text)![0])).toEqual(["Brief 4", "Brief 5", "Brief 6", "Brief 7", "Brief 8"]);
    expect(handoff!.omitted).toBe(3);
    expect(handoff!.messages.at(-1)!.text.length).toBeLessThan(4_100);
    expect(handoff!.messages.at(-1)!.text).toContain("bucky.read_conversation has the rest");
  });

  it("keeps a reply under way apart from a result that comes meanwhile", async () => {
    const { box, phone } = await asked();
    await tick(DUE - T0 - MINUTE);
    const long = await say(phone, box, "Draft the newsletter.");
    await tick(MINUTE);
    const run = box.turns().find((t) => t.turn.startsWith("r:"))!;
    await finish(box, await start(box, run), "3 mails need an answer.");
    await finish(box, long, "Here is the draft.");
    const next = await say(phone, box, "Shorter.");
    expect(next.handoff!.messages.map((m) => m.text)).toEqual([expect.stringContaining("3 mails need an answer.")]);
    expect((await rows("SELECT text FROM chat_messages WHERE tab = ? AND context_seq IS NOT NULL ORDER BY context_seq", MAIN)).map((m) => m.text)).toEqual([
      "Every morning at 01:05 UTC, summarize my inbox.", "I will.", "Draft the newsletter.", "Here is the draft.", "3 mails need an answer.", "Shorter.",
    ]);
  });

  it("runs on by itself once its chat is deleted", async () => {
    const box = await Box.connect("bot-brew", { caps: ["config", "info", "check"] });
    const phone = await device();
    await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: "t-side" });
    const turn = await say(phone, box, "Brief me every morning.", "t-side");
    await set(turn.turn, morning());
    await finish(box, turn, "I will.");
    await synced(box);
    expect((await info()).runs[0]!.chat).toEqual({ tab: "t-side", title: "Brief me every morning." });
    await phone.send({ t: "tab", op: "delete", bot: "brew-site", tab: "t-side" });
    expect((await info()).runs[0]!.chat).toBeUndefined();
    await tick(DUE - T0);
    const run = await start(box);
    expect(run.handoff).toBeUndefined();
    expect(run.text).not.toContain("the chat above");
    await finish(box, run, "3 mails need an answer.");
    expect((await inbox()).items.map((i) => i.tab)).toEqual([await runTab(run)]);
  });
});

describe("an alert of a routine that belongs to a chat", () => {
  const alert = { when: "Size M is available" };

  async function check(box: Box, result: string, reply: string): Promise<Turn> {
    const run = await start(box);
    if (result !== "missing") expect((await bucky(run.turn, "report_condition", { result })).ok).toBe(true);
    await finish(box, run, reply);
    return run;
  }

  it("reaches the chat once the condition is met, and other results do not", async () => {
    const { sub, read } = await subscriber("https://push.example/phone");
    await desk(env).subscribe(sub, { device: "phone", session: "s_phone" });
    const { box, phone } = await asked(morning({ title: "Size M", prompt: "Look at the shop", alert }));
    const before = await chat();
    await tick(DUE - T0);
    const run = await check(box, "clear", "Still sold out.");
    expect(run.text).toContain("Your final reply is posted there when it is news to the owner");
    expect(run.text).not.toContain("finish_silently last");
    expect(await chat()).toEqual(before);

    await tick(DAY);
    const tab = await runTab(await check(box, "matched", "Size M is back."));
    await tick(DAY);
    await check(box, "matched", "Size M is still there.");
    expect((await chat()).slice(before.length).map((m) => [m.text, m.inbox])).toEqual([["Size M is back.", "alert"]]);
    const [item] = (await inbox()).items;
    expect(item).toMatchObject({ kind: "alert", tab: MAIN, title: "Size M", summary: "Size M is back." });
    await vi.waitFor(() => expect(world.pushes).toHaveLength(1));
    expect(JSON.parse(await read(world.pushes[0]!.body))).toMatchObject({ title: "brew-site · Size M", body: "Size M is back.", url: `/bots/brew-site/tabs/${encodeURIComponent(MAIN)}?message=${item!.id}` });
    expect(phone.frames.flatMap((f) => (f.t === "event" && f.kind === "message" && f.message.run ? [f.message.run] : []))).toEqual([{ kind: "routine", automation: "morning", title: "Size M", tab }]);
  });

  it.each(["unknown", "missing"])("says there that the condition could not be verified, with what the run made of it (%s)", async (result) => {
    const { box, phone } = await asked(morning({ title: "Size M", prompt: "Look at the shop", alert }));
    await tick(DUE - T0);
    await check(box, result, "The shop asked for a sign-in.");
    const told = await rows("SELECT role, text, inbox FROM chat_messages WHERE tab = ? AND run IS NOT NULL ORDER BY id", MAIN);
    expect(told).toEqual([
      { role: "note", text: "Could not verify “Size M is available”. Check this run.", inbox: "notice" },
      { role: "bot", text: "The shop asked for a sign-in.", inbox: null },
    ]);
    const lead = '[Result of your routine "Size M" (Dec 7, 2093, 01:05), which ran beside this conversation.]';
    expect((await say(phone, box, "Why?")).handoff!.messages.map((m) => m.text)).toEqual(told.map((m) => `${lead}\n${m.text}`));
  });

  it("leaves the other results to the owner's choice", async () => {
    const { sub } = await subscriber("https://push.example/phone");
    await desk(env).subscribe(sub, { device: "phone", session: "s_phone" });
    const { box } = await asked(morning({ title: "Size M", prompt: "Look at the shop", alert, inbox: true }));
    await tick(DUE - T0);
    await check(box, "clear", "Still sold out.");
    expect((await chat()).at(-1)).toMatchObject({ text: "Still sold out.", inbox: "routine" });
    await tick(0);
    expect(world.pushes).toEqual([]);
  });
});

describe("where a routine's runs go", () => {
  it("keeps to itself when the bot says so, and comes into a chat on 'here'", async () => {
    const { box, phone, answer } = await asked(morning({ conversation: "new" }));
    expect(answer.text).not.toContain("this chat");
    expect(await body()).toMatchObject({ conversation: "new" });
    const turn = await say(phone, box, "Tell me about them here.");
    const change = { op: "put", item: { kind: "automation", key: "morning", body: { conversation: "here" } }, ifVersion: 1 };
    expect((await set(turn.turn, change)).text).toContain("posts its result back there");
    expect(await body()).toMatchObject({ conversation: "linked", chat: MAIN });
  });

  it("stays with its chat through edits made elsewhere, by the bot or the owner, and through an undo", async () => {
    const { box, phone } = await asked();
    await phone.send({ t: "tab", op: "open", bot: "brew-site", tab: "t-side" });
    const turn = await say(phone, box, "Make the brief shorter.", "t-side");
    const [item] = JSON.parse((await bucky(turn.turn, "list_settings", { kind: "automation", key: "morning" })).text);
    expect(item).toMatchObject({ body: { conversation: "linked" }, chat: "Every morning at 01:05 UTC, summarize m…" });
    expect(item.body).not.toHaveProperty("chat");
    const copied = { op: "put", item: { ...morning().item, body: { ...item.body, prompt: "Summarize the inbox in one line" } }, ifVersion: item.version };
    expect((await set(turn.turn, copied)).text).toContain('the chat "Every morning at 01:05 UTC, summarize m…"');
    expect(await body()).toMatchObject({ prompt: "Summarize the inbox in one line", chat: MAIN });

    const saved = await owner(morning({ prompt: "Two lines", conversation: "linked", chat: "t-side" }));
    expect(saved.error).toBeUndefined();
    expect(await body()).toMatchObject({ prompt: "Two lines", conversation: "linked", chat: MAIN });
    await owner({ op: "undo", id: saved.history[0]!.id });
    expect(await body()).toMatchObject({ prompt: "Summarize the inbox in one line", chat: MAIN });

    await owner(morning({ conversation: "new" }));
    expect(await body()).not.toHaveProperty("chat");
  });

  it("offers one ever-growing conversation to no new recurring routine", async () => {
    const { box, phone } = await asked(morning({ conversation: "new" }));
    const turn = await say(phone, box, "Keep one conversation for a digest.");
    expect(await set(turn.turn, { ...morning({ title: "Digest", prompt: "Digest it", conversation: "continue" }, "digest"), ifVersion: null }))
      .toEqual({ ok: false, text: expect.stringContaining("Use conversation 'here'") });
    expect((await owner(morning({ title: "Digest", prompt: "Digest it", conversation: "continue" }, "digest"))).error).toContain("Reload this page");
  });

  it("belongs to no chat when nobody made it in one", async () => {
    await Box.connect("bot-brew", { caps: ["config"] });
    expect((await owner(morning({ conversation: "linked" }))).error).toBeUndefined();
    expect(await body()).toMatchObject({ conversation: "new" });
  });
});
