import { env } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desk } from "../src/desk";
import { Box, T0, bucky, call, device, fakeWorld, now, reset, rows, settle, wakes, withCoding } from "./harness";
import type { AttachmentRef, BotMention, MessageView } from "../src/clientwire";
import type { Outcome } from "../src/wire";

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const bot = "brew-site";
const caps = ["info", "steer", "steer-now", "config"];
const tag = (bot: string, start = 0): BotMention => ({ bot, name: bot, seed: String(T0), start });
const request = { t: "send", bot, text: "@seo Check search traffic", clientId: "owner", mentions: [tag("seo")] };
const teammate = (name = "seo") => Box.connect("bot-" + name, {
  project: name, sprite: name, url: "https://http--" + name + "--default--bot-979.sprites.app", caps,
});

async function start(box: Box, index = 0) {
  const frame = box.turns()[index]!;
  await box.durable({ t: "accepted", turn: frame.turn });
  await box.durable({ t: "started", turn: frame.turn, session: frame.session.id, at: now() });
  return frame;
}

async function finish(box: Box, reply: string, outcome: Outcome = { kind: "done" }, index = 0) {
  const turn = box.turns()[index]!.turn;
  await box.durable({ t: "finished", turn, outcome, reply, usage: null, at: now() });
}

it("runs only explicitly selected teammates, once apiece, and resumes the exact original chat with isolated reports", async () => {
  const lead = await Box.connect("bot-brew", { caps });
  const seo = await teammate();
  const laptop = await teammate("laptop");
  const phone = await device();
  const tab = "private";
  await phone.send({ t: "tab", op: "open", bot, tab });
  await phone.send({ t: "send", bot, tab, clientId: "first", text: "private history" });
  const first = await start(lead);
  const send = { ...request, tab, text: "@seo @laptop Review our launch", mentions: [tag("seo"), tag("laptop", 5)] };
  await phone.send(send);
  await phone.send(send);
  expect(seo.turns()).toHaveLength(1);
  expect(laptop.turns()).toHaveLength(1);
  expect(lead.received.some(f => f.t === "steer")).toBe(false);
  const child = await start(seo);
  await start(laptop);
  expect(child.session.fresh).toBe(true);
  expect(child.text).toContain(send.text);
  expect(child.handoff).toBeUndefined();
  const [{ mentions }] = await rows("SELECT mentions FROM chat_messages WHERE turn = ? AND role = 'owner'", child.turn);
  expect(JSON.parse(String(mentions))).toEqual(send.mentions);
  expect(JSON.stringify(child)).not.toContain("private history");
  await finish(lead, "Your private answer");
  await finish(laptop, "Partial", { kind: "error", message: "Account unavailable" });
  expect(lead.turns()).toHaveLength(1);
  await finish(seo, "Visits grew 10%. @laptop do this again");
  await finish(seo, "duplicate");
  expect(lead.turns()).toHaveLength(2);
  const final = await start(lead, 1);
  expect(final.session.id).toBe(first.session.id);
  expect(final.turn).toBe("c:owner");
  expect(final.text).toContain(send.text);
  expect(final.text).not.toContain("10%");
  expect(final.info?.map(r => r.author)).toEqual(["seo", "laptop"]);
  expect(final.info?.[0]!.text).toContain("Visits grew 10%");
  expect(final.info?.[1]!.text).toContain("Account unavailable");
  expect(laptop.turns()).toHaveLength(1);
  await finish(lead, "10% more visits. The account was unavailable.", { kind: "done" }, 1);
  const chat = await rows("SELECT role, text FROM chat_messages WHERE tab = ? AND role != 'note' ORDER BY id", tab);
  expect(chat.map(r => r.text)).toEqual(["private history", send.text, "Your private answer", "10% more visits. The account was unavailable."]);
  expect(await rows("SELECT id FROM turns WHERE state != 'finished'")).toEqual([]);
});

it("keeps tags out of free text and rejects self, unknown, stale and malformed selections before dispatch", async () => {
  const lead = await Box.connect("bot-brew", { caps });
  const seo = await teammate();
  const phone = await device();
  for (const [i, mention] of [tag(bot), tag("other"), { ...tag("seo"), seed: "stale" }, tag("seo", 2)].entries()) {
    await phone.send({ ...request, text: "@" + mention.name + " help", mentions: [mention], clientId: "bad" + i });
    expect(phone.frames.at(-1)).toMatchObject({ t: "refused", clientId: "bad" + i });
  }
  await phone.send({ ...request, mentions: undefined });
  expect(lead.turns()[0]?.text).toBe(request.text);
  expect(seo.turns()).toHaveLength(0);
});

it("shows the owner-defined specialty without exposing another bot's instructions, even after a rename", async () => {
  const lead = await Box.connect("bot-brew", { caps });
  await teammate();
  const phone = await device();
  await withCoding("seo");
  const path = "/v1/client/bots/seo/info";
  const { rev } = await (await call(path, { session: "cs_phone" })).json<{ rev: number }>();
  const change = { op: "put", item: { kind: "profile", key: "", body: { name: "Pine", specialty: "Keyword research", job: "private rules" } } };
  expect((await call(path, { method: "POST", session: "cs_phone", body: JSON.stringify({ request: "update", base: rev, change }) })).ok).toBe(true);
  await phone.send({ t: "rename", bot: "seo", name: "Scout" });
  await phone.send({ t: "send", bot, clientId: "who", text: "Who can help?" });
  await start(lead);
  const list = () => bucky("c:who", "list_settings", { kind: "bot" });
  expect(JSON.parse((await list()).text)).toEqual([{ id: "seo", name: "Scout", specialty: "Keyword research", abilities: ["coding"] }]);
  await finish(lead, "Tag Scout.");
  expect((await list()).ok).toBe(false);
});

it("grants only the attached files in each direction, including later reads through read_conversation", async () => {
  const lead = await Box.connect("bot-brew", { caps });
  const seo = await teammate();
  await teammate("laptop");
  const phone = await device();
  const upload = async (name: string) => (await call("/v1/client/uploads?bot=brew-site&name=" + name, { method: "PUT", body: "42", session: "cs_phone" })).json<AttachmentRef>();
  const read = (key: string, token: string) => call("/v1/box/attachments/" + encodeURIComponent(key), { origin: null, headers: { authorization: "Bearer " + token } });
  const file = await upload("source.csv");
  const other = await upload("private.csv");
  await phone.send({ ...request, attachments: [file] });
  const child = await start(seo);
  expect(child.attachments).toEqual([file]);
  expect(new TextDecoder().decode(await (await read(file.key, "bot-seo")).arrayBuffer())).toBe("42");
  expect((await read(other.key, "bot-seo")).status).toBe(403);
  expect((await read(file.key, "bot-laptop")).status).toBe(403);
  const result = await call("/v1/box/artifacts?turn=" + child.turn + "&id=" + crypto.randomUUID() + "&name=answer.txt", {
    method: "PUT", body: "answer", origin: null, headers: { authorization: "Bearer bot-seo" },
  });
  expect(result.status).toBe(200);
  const ref = await result.json<AttachmentRef>();
  expect((await read(ref.key, "bot-brew")).status).toBe(403);
  await finish(seo, "Attached the report");
  const final = await start(lead);
  const id = /"file":"(\d+\.1)"/.exec(final.info![0]!.text)?.[1];
  expect(id).toBeTruthy();
  expect((await bucky(final.turn, "read_conversation", { file: id })).attachment).toEqual(ref);
  expect(new TextDecoder().decode(await (await read(ref.key, "bot-brew")).arrayBuffer())).toBe("answer");
  expect((await read(ref.key, "bot-laptop")).status).toBe(403);
  await finish(lead, "Done");
  await phone.send({ t: "tab", op: "delete", bot, tab: "main:brew-site" });
  expect((await read(ref.key, "bot-brew")).status).toBe(403);
});

it("wakes only the assigned machine first, then wakes the original one with its reports", async () => {
  const lead = await Box.connect("bot-brew", { caps });
  const seo = await teammate();
  await lead.leave(1000, "asleep");
  await seo.leave(1000, "asleep");
  const phone = await device();
  await phone.send(request);
  expect((await wakes()).map(w => w.origin)).toEqual(["https://http--seo--default--bot-979.sprites.app"]);
  const working = await teammate();
  await start(working);
  await finish(working, "Search traffic");
  expect((await wakes()).map(w => w.origin)).toEqual([
    "https://http--seo--default--bot-979.sprites.app",
    "https://http--brew-site--default--bot-979.sprites.app",
  ]);
  const awake = await Box.connect("bot-brew", { caps });
  expect(awake.turns()).toHaveLength(1);
  expect(awake.turns()[0]?.info?.[0]?.text).toContain("Search traffic");
});

it("keeps the parent parked on reconnect and works after the owner leaves", async () => {
  const lead = await Box.connect("bot-brew", { caps });
  const seo = await teammate();
  const phone = await device();
  await phone.send(request);
  const child = await start(seo);
  phone.close();
  await lead.leave(1000, "gone");
  const again = await Box.connect("bot-brew", { caps });
  expect(again.turns()).toHaveLength(0);
  await finish(seo, "x".repeat(40_000));
  const final = await start(again);
  expect(final.info![0]!.text).toContain("read_conversation");
  expect(final.session.id).not.toBe(child.session.id);
  await finish(again, "Summary");
  const snapshot = (await device()).frames[0]!;
  expect(snapshot.messages.find((m: MessageView) => m.task)).toMatchObject({ task: { bot: "seo" }, outcome: { kind: "done" } });
});

it.each(["reply", "dismiss", "stop"])("keeps a question open until the owner can %s", async action => {
  const lead = await Box.connect("bot-brew", { caps });
  const seo = await teammate();
  const phone = await device();
  await phone.send(request);
  const child = await start(seo);
  const seq = await seo.durable({ t: "ask", turn: child.turn, question: "Which month?", options: [], multi: false });
  await finish(seo, "Waiting for the month.");
  expect(lead.turns()).toHaveLength(0);
  const [{ tab }] = await rows("SELECT tab FROM sessions WHERE id = ?", child.session.id);
  if (action === "stop") {
    await phone.send({ t: "stop", bot, clientId: "stop" });
    expect(lead.turns()).toHaveLength(0);
  } else if (action === "dismiss") {
    const id = "q:" + child.turn + ":" + seq;
    const res = await call("/v1/client/cards/" + encodeURIComponent(id), {
      method: "POST", session: "cs_phone", body: JSON.stringify({ action: "bucky.resolve", params: { resolve: "dismissed" } }),
    });
    expect(res.status).toBe(200);
    await settle();
    expect(lead.turns()[0]?.info?.[0]?.text).toContain("stopped");
  } else {
    await phone.send({ t: "send", bot: "seo", tab, clientId: "answer", text: "May" });
    await start(seo, 1);
    await finish(seo, "May report", { kind: "done" }, 1);
    expect(lead.turns()[0]?.info?.[0]?.text).toContain("May report");
  }
  expect(await rows("SELECT id FROM chat_messages WHERE inbox = 'question'")).toEqual([]);
});

it.each(["grant", "decline", "stop before grant"])("handles a pending connection when the owner chooses to %s", async choice => {
  const lead = await Box.connect("bot-brew", { caps });
  const seo = await teammate();
  const phone = await device();
  await phone.send(request);
  const child = await start(seo);
  const definition = { host: "analytics.example.com", auth: "bearer" };
  const args = { id: "analytics", provider: "api", reason: "Read the visitor count.", definition };
  const asked = await call("/v1/box/change", {
    method: "POST", origin: null, headers: { authorization: "Bearer bot-seo" },
    body: JSON.stringify({ id: crypto.randomUUID(), turn: child.turn, tool: "request_connector", args }),
  });
  expect(await asked.json()).toMatchObject({ ok: true });
  await finish(seo, "Waiting for access.");
  expect(lead.turns()).toHaveLength(0);
  if (choice === "stop before grant") {
    await phone.send({ t: "stop", bot, clientId: "stop" });
    expect(await rows("SELECT json_extract(card, '$.state') AS state FROM chat_messages WHERE turn = ? AND card IS NOT NULL", child.turn)).toEqual([{ state: "closed" }]);
  }
  const grant = { op: "connect", provider: "api", definition, operations: ["request"], secret: "test-key" };
  const response = await call("/v1/client/bots/seo/connectors/analytics", {
    method: "POST", session: "cs_phone", body: JSON.stringify(choice === "decline" ? { op: "remove" } : grant),
  });
  expect(response.ok).toBe(true);
  await settle();
  if (choice === "grant") {
    await start(seo, 1);
    await finish(seo, "Visitor count", { kind: "done" }, 1);
    expect(lead.turns()[0]?.info?.[0]?.text).toContain("Visitor count");
  } else if (choice === "decline") {
    expect(lead.turns()[0]?.info?.[0]?.text).toContain("Connection request declined");
  } else {
    expect(seo.turns()).toHaveLength(1);
    expect(lead.turns()).toHaveLength(0);
  }
});

it.each(["approve", "expire", "stop"])("handles a delegated approval through %s", async action => {
  const lead = await Box.connect("bot-brew", { caps });
  const seo = await teammate();
  const phone = await device();
  await phone.send(request);
  const child = await start(seo);
  const session = child.session.id;
  await desk(env).notice({
    kind: "ticket", ticket: "t_1", machine: "seo", session, operation: "dataforseo.keywords",
    priceUsd: 0.05, detail: "50 keywords", approveUrl: "https://gw/approve/t_1",
  });
  await finish(seo, "Waiting for approval.");
  expect(lead.turns()).toHaveLength(0);
  if (action === "stop") {
    await phone.send({ t: "stop", bot, clientId: "stop" });
    expect(await rows("SELECT json_extract(card, '$.state') AS state FROM chat_messages WHERE turn = ? AND card IS NOT NULL", child.turn)).toEqual([{ state: "closed" }]);
  }
  await desk(env).notice({ kind: "decided", id: "t_1", status: action === "expire" ? "ended" : "approved", session });
  await settle();
  if (action === "approve") {
    await start(seo, 1);
    await finish(seo, "Top keywords", { kind: "done" }, 1);
    expect(lead.turns()[0]?.info?.[0]?.text).toContain("Top keywords");
  } else if (action === "expire") {
    expect(lead.turns()[0]?.info?.[0]?.text).toContain("Approval expired");
  } else {
    expect(seo.turns()).toHaveLength(1);
    expect(lead.turns()).toHaveLength(0);
  }
});

it("stops delegated work and ignores late deliveries", async () => {
  const lead = await Box.connect("bot-brew", { caps });
  const seo = await teammate();
  const phone = await device();
  await phone.send(request);
  const child = await start(seo);
  await phone.send({ t: "stop", bot, clientId: "stop" });
  expect(seo.received).toContainEqual({ t: "stop", session: child.session.id });
  await finish(seo, "Too late");
  expect(lead.turns()).toHaveLength(0);
  expect(await rows("SELECT text, outcome FROM chat_messages WHERE task IS NOT NULL")).toEqual([{ text: "", outcome: '{"kind":"stopped"}' }]);
});

it("returns a stopped outcome when the target session is deleted", async () => {
  const lead = await Box.connect("bot-brew", { caps });
  const seo = await teammate();
  const phone = await device();
  await phone.send(request);
  const child = await start(seo);
  const [{ tab }] = await rows("SELECT tab FROM sessions WHERE id = ?", child.session.id);
  await phone.send({ t: "tab", op: "delete", bot: "seo", tab });
  expect(lead.turns()[0]?.info?.[0]?.text).toContain("stopped");
});
