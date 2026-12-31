import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseClientFrame } from "../src/clientwire";
import { maskPosition, POSITION_FALLBACK, POSITION_LABEL } from "../src/position";
import { parseBoxFrame, SHARE_KINDS } from "../src/wire";
import { Box, bucky, device, fakeWorld, now, reset, rows, tick, withCoding } from "./harness";

const bot = "brew-site";
const sources = (turn: string) => bucky(turn, "list_settings", { kind: "source" });
const question = { t: "ask" as const, question: "Where should I look for lunch?", share: "location" as const, options: [], multi: false };

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("accepts only a single supported share mode and no competing actions", () => {
  const frame = { ...question, seq: 1, turn: "c:lunch" };
  for (const share of SHARE_KINDS) {
    expect(parseBoxFrame(JSON.stringify({ ...frame, share }))).toEqual({ ...frame, share });
  }
  for (const extra of [{ share: "messages" }, { share: ["files"] }, { screen: true }, { chrome: true }, { options: ["OK"] }, { multi: true }]) {
    expect(parseBoxFrame(JSON.stringify({ ...frame, ...extra }))).toBeNull();
  }
});

it("masks decimal echoes with normalized zeros and keeps unrelated numbers intact", () => {
  const pt = { latitude: -12.345, longitude: 67.89, timestamp: now(), radius: 100 };
  expect(maskPosition("-12.3450, 67.89, +67.890, 167.890 and 12.50", pt)).toBe("[latitude], [longitude], [longitude], 167.890 and 12.50");
  expect(maskPosition("-12.345, 67.890")).toBe("[coordinate], [coordinate]");
});

it("accepts a rounded point only as a dedicated, single-recipient receipt", () => {
  const position = { card: "q:c:request:1", latitude: 12.345, longitude: 67.89, radius: 200, timestamp: now() };
  const frame = { t: "send", bot, text: POSITION_LABEL, tab: null, clientId: "fix", attachments: [], position };
  expect(parseClientFrame(JSON.stringify(frame))).toEqual(frame);
  for (const invalid of [{ latitude: 12.34567 }, { longitude: 181 }, { radius: 11 }, { radius: 0 }, { timestamp: null }, { card: "" }]) {
    expect(parseClientFrame(JSON.stringify({ ...frame, position: { ...position, ...invalid } }))).toBeNull();
  }
  expect(parseClientFrame(JSON.stringify({ ...frame, text: "Other message" }))).toBeNull();
});

it("finds the source directory when a tool search names the missing evidence", async () => {
  const box = await Box.connect();
  const browser = await device();
  await browser.send({ t: "send", clientId: "latest", bot, text: "明天會有臨時調整嗎？" });
  const { turn } = box.turns()[0]!;
  for (const query of ["browser sign-in", "nearby location"]) {
    const answer = await bucky(turn, "search_context", { kind: "tool", query, limit: 1 });
    expect(JSON.parse(answer.text)).toMatchObject({ tool: "list_settings" });
  }
});

it("discovers live owner sources without reading private records", async () => {
  const box = await Box.connect("bot-brew", { caps: ["screen", "companion"] });
  const browser = await device();
  expect((await sources("c:unrelated")).ok).toBe(false);
  await browser.send({ t: "send", clientId: "plan", bot, text: "What are my next steps?" });
  const { turn } = box.turns()[0]!;
  const list = await sources(turn);
  expect(list.ok).toBe(true);
  expect(JSON.parse(list.text)).toMatchObject({
    public: { recent: expect.stringContaining("posts and replies") },
    personal: {
      connections: expect.arrayContaining([expect.objectContaining({ key: "google", status: "not_connected", capability: expect.stringContaining("Calendar") })]),
      request: { tool: "chat.ask_user", screen: false, shareOptions: SHARE_KINDS },
      browser: expect.stringMatching(/chat\.open_screen.*list_settings.*official API docs.*request_connector/),
      chromeOnOwnerComputer: "not_lent",
    },
  });
  await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "ok", at: now(), usage: null });
  expect((await sources(turn)).ok).toBe(false);
  await box.durable({ ...question, turn });
  expect(browser.events().some(f => f.kind === "message" && f.message.card)).toBe(false);
});

it("never shows a device request for unattended work or after a turn ends", async () => {
  const box = await Box.connect("bot-brew", { caps: ["config", "unattended"] });
  await withCoding();
  const sync = box.received.filter(frame => frame.t === "sync").at(-1)!;
  await box.send({ t: "synced", rev: sync.rev, ok: true, detail: null });
  const browser = await device();
  await browser.send({ t: "send", clientId: "work", bot, text: "/auto update the report" });
  const { turn, unattended } = box.turns()[0]!;
  expect(unattended).toBe(true);
  expect(JSON.parse((await sources(turn)).text).personal.request).toBeNull();
  await box.durable({ ...question, turn });
  await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "ok", at: now(), usage: null });
  await box.durable({ ...question, turn });
  expect(browser.events().some(f => f.kind === "message" && f.message.card)).toBe(false);
});

it("asks once in chat and carries a typed alternative into the next turn", async () => {
  const box = await Box.connect();
  const phone = await device();
  await phone.send({ t: "send", clientId: "lunch", bot, text: "我附近有什麼午餐？" });
  const { turn, session } = box.turns()[0]!;
  expect(JSON.parse((await sources(turn)).text).personal).toMatchObject({ browser: null, chromeOnOwnerComputer: "unsupported" });
  await box.durable({ t: "accepted", turn });
  await box.durable({ t: "started", turn, session: session.id, at: now() });
  const seq = await box.durable({ ...question, turn });
  await box.send({ ...question, turn, seq });
  await box.durable({ ...question, turn, question: "Could you share your location?" });
  const cards = () => phone.events().flatMap(f => f.kind === "message" && f.message.card ? [f.message.card] : []);
  expect(cards()).toMatchObject([{ state: "open", data: { share: "location", question: question.question } }]);
  await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "", at: now(), usage: null });
  await phone.send({ t: "send", clientId: "area", bot, text: "台北車站" });
  await vi.waitFor(() => expect(cards().at(-1)).toMatchObject({ state: "closed", outcome: "Answered" }));
  expect(box.turns().at(-1)).toMatchObject({ session: { id: session.id }, text: "台北車站" });
});

it("deduplicates a device request within a turn without losing other inputs or future requests", async () => {
  const box = await Box.connect();
  const phone = await device();
  for (const clientId of ["first", "second"]) {
    await phone.send({ t: "send", clientId, bot, text: "Help with my trip" });
    await vi.waitFor(() => expect(box.turns()).toHaveLength(clientId === "first" ? 1 : 2));
    const { turn, session } = box.turns().at(-1)!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "started", turn, session: session.id, at: now() });
    await box.durable({ ...question, turn });
    await box.durable({ ...question, turn });
    if (clientId === "first") await box.durable({ ...question, turn, share: "files", question: "Can you attach the itinerary?" });
    await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "", at: now(), usage: null });
  }
  const shown = () => phone.events().flatMap(f => f.kind === "message" && f.message.card?.state === "open" ? [f.message.card.data.share] : []);
  await vi.waitFor(() => expect(shown()).toEqual(["location", "files", "location"]));
});

it("rejects a late share if a second device already answered that question", async () => {
  const box = await Box.connect();
  const phone = await device();
  const laptop = await device();
  await phone.send({ t: "send", clientId: "nearby", bot, text: "Lunch near me?" });
  const { turn } = box.turns()[0]!;
  const seq = await box.durable({ ...question, turn });
  await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "", at: now(), usage: null });
  await laptop.send({ t: "send", clientId: "skip", bot, text: "Skip. I don't need restaurant suggestions." });
  const skip = box.turns().at(-1)!;
  await box.durable({ t: "finished", turn: skip.turn, outcome: { kind: "done" }, reply: "OK", at: now(), usage: null });
  const position = { card: `q:${turn}:${seq}`, latitude: 12.345, longitude: 67.89, radius: 200, timestamp: now() };
  await phone.send({ t: "send", clientId: "late", bot, text: POSITION_LABEL, position });
  expect(box.turns()).toHaveLength(2);
  expect(phone.frames).toContainEqual(expect.objectContaining({ t: "refused", clientId: "late" }));
});


async function requestLocation() {
  const box = await Box.connect();
  const phone = await device();
  await phone.send({ t: "send", clientId: "request", bot, text: "Nearby?" });
  const { turn } = box.turns()[0]!;
  const seq = await box.durable({ ...question, turn });
  await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "", at: now(), usage: null });
  const position = { card: `q:${turn}:${seq}`, latitude: 12.345, longitude: 67.89, radius: 200, timestamp: now() };
  const message = { t: "send", clientId: "reply", bot, text: POSITION_LABEL, position };
  return { box, phone, message };
}

it("limits a fix to the requesting bot and tab, and rejects a stale fix without closing the card", async () => {
  const { box, phone, message } = await requestLocation();
  const other = await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app" });
  await phone.send({ ...message, bot: "seo", clientId: "elsewhere" });
  await phone.send({ t: "tab", bot, tab: "unrelated", op: "open" });
  await phone.send({ ...message, tab: "unrelated", clientId: "another" });
  await tick(301_000);
  await phone.send(message);
  expect(phone.frames.filter(f => f.t === "refused").map(f => f.clientId)).toEqual(["elsewhere", "another", "reply"]);
  expect(other.turns()).toHaveLength(0);
  expect(box.turns()).toHaveLength(1);
  await phone.send({ ...message, position: { ...message.position, timestamp: now() }, clientId: "fresh" });
  expect(box.turns().at(-1)?.text).toContain("12.345");
});

it.each(["stop", "expire"])("keeps a queued location out of storage and a later reconnect on %s", async mode => {
  const { box, phone, message } = await requestLocation();
  await box.leave(1000, "offline");
  await phone.send(message);
  expect(await rows("SELECT text FROM turns WHERE id = 'c:reply'")).toMatchObject([{ text: POSITION_FALLBACK }]);
  if (mode === "stop") await phone.send({ t: "stop", bot, tab: null, clientId: "cancel" });
  else await tick(301_000);
  const again = await Box.connect();
  expect(again.turns().map(frame => frame.text)).toEqual(mode === "stop" ? [] : [POSITION_FALLBACK]);
  expect(JSON.stringify(phone.frames)).not.toMatch(/12\.345|67\.890/);
});
