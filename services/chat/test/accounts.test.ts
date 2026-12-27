import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FOUNDER, accountId } from "../../gateway/src/identity";
import type { MachineSink } from "../../gateway/src/machine";
import { type Desk, TOKEN_RECHECK_MS, deskOf } from "../src/desk";
import { terminal } from "../src/terminal";
import { Box, type Device, call, device, fakeWorld, gateway, now, reset, rows, setNow, socket, tick, watchAlso } from "./harness";

const B = accountId("abbbbbbbbbbbbbbb");
const B_PHONE = `cs2.${B}.${"p".repeat(43)}`;
const fake = () =>
  env.GATEWAY as unknown as {
    addSession(token: string, device: string): Promise<void>;
    usePool(answers: unknown): Promise<void>;
    poolSeen(): Promise<Record<string, unknown>[]>;
  };
const bk1 = (bot: string, account: string = B) => `bk1.k1.${account}.${bot}.1.mac`;

async function resetB(): Promise<void> {
  await watchAlso(deskOf(env, B));
  await runInDurableObject(deskOf(env, B), async (_, state) => {
    for (const ws of state.getWebSockets()) ws.close(1000, "reset");
    await state.storage.deleteAlarm();
    for (const t of ["projects", "retired_bot_ids", "sessions", "turns", "chat_messages", "events", "tabs", "config_versions"]) state.storage.sql.exec(`DELETE FROM ${t}`);
    state.storage.sql.exec("DELETE FROM settings WHERE key = 'metered_bots_imported'");
  });
}

/** Account B's bot `garden`, made from B's device through the pool, its box connected with B's own bot token. */
async function bGarden() {
  await fake().usePool({});
  const phone = await device(B_PHONE);
  await phone.send({ t: "make", clientId: "kb", name: "garden", job: "" });
  await vi.waitFor(async () => expect((await fake().poolSeen()).some((c) => c.op === "make")).toBe(true));
  const sprite = (await fake().poolSeen()).find((c) => c.op === "place")!.preferred as string;
  const box = await Box.connect(bk1("garden"), { project: "garden", sprite, url: `https://http--${sprite}--default--bot-979.sprites.app`, caps: ["config"] });
  await box.send({ t: "synced", rev: 1, ok: true, detail: null });
  await vi.waitFor(() => expect(phone.frames.some((f) => f.t === "event" && f.kind === "bot" && f.bot.id === "garden" && f.bot.online)).toBe(true));
  return { phone, box, sprite };
}

beforeEach(async () => {
  await reset();
  await resetB();
  fakeWorld();
  await fake().addSession(B_PHONE, "Pixel Chrome");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("a second account (A10)", () => {
  it("makes its bot on a machine of its own, under its own account, and its box reaches only its Desk", async () => {
    const founderBox = await Box.connect("bot-brew");
    const founder = await device();
    const { phone, box, sprite } = await bGarden();
    expect(sprite).toMatch(/^bot-[a-z2-7]{12}$/);
    expect((await fake().poolSeen()).filter((c) => c.op === "place" || c.op === "make").map((c) => [c.op, c.account, c.bot])).toEqual([["place", B, "garden"], ["make", B, "garden"]]);
    expect(phone.frames.find((f) => f.t === "snapshot")!.bots).toEqual([]);
    expect(founder.frames.find((f) => f.t === "snapshot")!.bots.map((b: { id: string }) => b.id)).toEqual(["brew-site"]);

    await phone.send({ t: "send", bot: "garden", clientId: "b1", text: "water the roses" });
    await vi.waitFor(() => expect(box.turns().map((t) => t.text)).toEqual(["water the roses"]));
    await founder.send({ t: "send", bot: "brew-site", clientId: "f1", text: "ship the menu" });
    await vi.waitFor(() => expect(founderBox.turns().map((t) => t.text)).toEqual(["ship the menu"]));
    await tick(0);
    expect(JSON.stringify(founder.frames)).not.toMatch(/garden|water the roses/);
    expect(JSON.stringify(phone.frames)).not.toMatch(/brew-site|ship the menu/);
    expect(box.turns()).toHaveLength(1);
    expect(founderBox.turns()).toHaveLength(1);
    expect(await rows("SELECT bot FROM chat_messages")).toEqual([{ bot: "brew-site" }]);
  });

  it("answers neither account's REST routes about the other's bots", async () => {
    await Box.connect("bot-brew");
    await bGarden();
    const read = (path: string, session: string) => call(path, { session });
    expect((await read("/v1/client/bots/brew-site/info", B_PHONE)).status).toBe(404);
    expect((await read("/v1/client/bots/garden/info", "cs_phone")).status).toBe(404);
    expect((await read("/v1/client/bots/garden/info", B_PHONE)).status).toBe(200);
    expect(await (await read("/v1/client/bots/brew-site/messages", B_PHONE)).json()).toEqual({ messages: [] });
    expect((await read("/v1/client/library", B_PHONE)).status).toBe(403);
    expect(await (await read("/v1/client/me", B_PHONE)).json()).toEqual({ device: "Pixel Chrome", library: false });
  });

  it("keeps each account's attachments to itself, for its devices and its bots' boxes", async () => {
    const founderBox = await Box.connect("bot-brew");
    const { box } = await bGarden();
    const put = (session: string, bot: string) =>
      call(`/v1/client/uploads?bot=${bot}&name=a.txt`, { method: "PUT", session, body: "hi", headers: { "content-type": "text/plain", "content-length": "2" } });
    const mine = await (await put(B_PHONE, "garden")).json<{ key: string }>();
    expect(mine.key).toMatch(new RegExp(`^files/${B}/garden/[0-9a-f-]{36}/a\\.txt$`));
    const founders = await (await put("cs_phone", "brew-site")).json<{ key: string }>();
    expect(founders.key).toMatch(/^att\/brew-site\//);
    expect((await put(B_PHONE, "brew-site")).status).toBe(404);

    const get = (key: string, session: string) => call(`/v1/client/attachments/${encodeURIComponent(key)}`, { session });
    expect((await get(mine.key, B_PHONE)).status).toBe(200);
    expect((await get(mine.key, "cs_phone")).status).toBe(404);
    expect((await get(founders.key, B_PHONE)).status).toBe(404);

    const fetchAs = (token: string, key: string) =>
      call(`/v1/box/attachments/${encodeURIComponent(key)}`, { origin: null, headers: { authorization: `Bearer ${token}` } });
    expect((await fetchAs(bk1("garden"), mine.key)).status).toBe(200);
    expect((await fetchAs(bk1("garden"), founders.key)).status).toBe(403);
    expect((await fetchAs("bot-brew", mine.key)).status).toBe(403);
    expect(founderBox.closed).toBe(null);
    expect(box.closed).toBe(null);
  });

  it("refuses a box whose token names a bot its account does not have, and another account's terminal", async () => {
    await Box.connect("bot-brew");
    await bGarden();
    const connect = (token: string) =>
      call("/v1/box/connect", { origin: null, headers: { upgrade: "websocket", authorization: `Bearer ${token}` } });
    expect((await connect(bk1("brew-site"))).status).toBe(401);
    expect((await connect(bk1("garden", "accccccccccccccc"))).status).toBe(401);

    const ticket = "tt_" + "x".repeat(22);
    await terminal(env, ticket).open({ ticket, account: FOUNDER, bot: "brew-site", sprite: "bot-brew", session: "s", writerEpoch: 1 });
    const dial = (session: string) => call(`/v1/client/terminal/${ticket}`, { session, headers: { upgrade: "websocket" } });
    expect((await dial(B_PHONE)).status).toBe(403);
    const own = await dial("cs_phone");
    expect(own.status).toBe(101);
    own.webSocket!.accept();
    own.webSocket!.close(1000, "done");
  });

  it("resolves a box from the authenticated bot, including during deletion, before replacing its link", async () => {
    const { box, sprite } = await bGarden();
    const read = (path: string, bot: string) => call("/v1/box/" + path, {
      origin: null,
      headers: { authorization: `Bearer ${bk1(bot)}`, "x-sprite": sprite, "x-bot-id": "garden", ...(path === "connect" ? { upgrade: "websocket" } : {}) },
      ...(path === "change" ? { method: "POST", body: JSON.stringify({ id: "read", turn: null, tool: "list_settings", args: { kind: "connector" } }) } : {}),
    });
    expect((await read("config", "garden")).status).toBe(200);
    expect(await (await read("change", "garden")).json()).toMatchObject({ ok: true });
    const refused = async (bot: string) => {
      for (const path of ["connect", "config", "change", "attachments/missing"]) expect((await read(path, bot)).status, path).toBe(401);
      await tick(0);
      expect(box.closed).toBeNull();
    };
    await refused("unknown");
    await runInDurableObject(deskOf(env, B), (_, state) => {
      state.storage.sql.exec("UPDATE projects SET state = 'deleting' WHERE name = 'garden'");
    });
    await refused("garden");
  });

  it("drops a device socket whose session moved to another account's Desk", async () => {
    const b = await socket(B_PHONE);
    expect(b.status).toBe(101);
    const res = await deskOf(env, FOUNDER).fetch("https://chat/connect", { headers: { upgrade: "websocket", "x-client-session": B_PHONE } });
    res.webSocket!.accept();
    const closed = new Promise<number>((ok) => res.webSocket!.addEventListener("close", (e) => ok(e.code)));
    setNow(now() + TOKEN_RECHECK_MS + 1);
    res.webSocket!.send(JSON.stringify({ t: "hello", since: null }));
    expect(await closed).toBe(1008);
  });

  it("deletes its bot through the gateway under its own account", async () => {
    const { phone, sprite } = await bGarden();
    await phone.send({ t: "delete", bot: "garden" });
    await vi.waitFor(async () => expect(await gateway().bots()).toEqual([["make", "garden"], ["delete", sprite, B, "garden"]]));
  });

  it("reserves ids metered before the Desk kept deleted ids and reads only its own bot creation times for Billing", async () => {
    await fake().usePool({ meteredBotIds: { [B]: ["garden"], [FOUNDER]: ["garden-2"] } });
    const phone = await device(B_PHONE);
    await phone.send({ t: "make", clientId: "k", name: "Garden", job: "" });
    expect(phone.frames.find((f) => f.t === "made")?.bot.id).toBe("garden-2");
    const created = now();
    await tick(5_000);
    expect((await call("/v1/client/plan", { session: B_PHONE })).status).toBe(200);
    expect((await fake().poolSeen()).find((c) => c.op === "plan")).toEqual({ op: "plan", account: B, botCreatedAt: { "garden-2": created }, filesBytes: 0 });
  });

  it("retries a failed history import and can make more than 99 bots whose names share a slug", async () => {
    const phone = await device(B_PHONE);
    const make = { t: "make", clientId: "k", name: "負責人", job: "" };
    await fake().usePool({ historyUnavailable: true });
    await phone.send(make);
    expect(phone.frames.at(-1)).toMatchObject({ t: "refused", clientId: "k" });
    const ids = Array.from({ length: 99 }, (_, i) => i === 0 ? "bot" : `bot-${i + 1}`);
    await fake().usePool({ meteredBotIds: { [B]: ids } });
    await phone.send(make);
    expect(phone.frames.find((f) => f.t === "made")?.bot.id).toBe("bot-100");
    await fake().usePool({ historyUnavailable: true });
    await phone.send({ ...make, clientId: "k2" });
    expect(phone.frames.filter((f) => f.t === "made").map((f) => f.bot.id)).toEqual(["bot-100", "bot-101"]);
  });
});

describe("a computer out of stock", () => {
  const SOLD_OUT = { provider: "sprites", name: "Fly Sprites", perAccount: 10, available: false };

  it("refuses a new bot on a computer with no room for it, saying why, and makes nothing", async () => {
    await fake().usePool({ options: [SOLD_OUT] });
    const phone = await device(B_PHONE);
    await phone.send({ t: "make", clientId: "k1", name: "garden", job: "", provider: "sprites" });
    await vi.waitFor(() => expect(phone.frames.at(-1)).toEqual({ t: "refused", clientId: "k1", reason: "Fly Sprites is out of stock right now, so a new bot cannot be made there." }));
    expect((await fake().poolSeen()).map((c) => c.op)).toEqual(["options"]);
    expect(await runInDurableObject(deskOf(env, B), (_, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM projects").one().n)).toBe(0);
  });

  it("refuses a bot past those the plan has room for, saying so", async () => {
    await fake().usePool({ options: [{ ...SOLD_OUT, botLimit: 15 }] });
    const phone = await device(B_PHONE);
    await phone.send({ t: "make", clientId: "k1", name: "garden", job: "", provider: "sprites" });
    await vi.waitFor(() => expect(phone.frames.at(-1)).toEqual({ t: "refused", clientId: "k1", reason: "Your plan has room for 15 bots. Delete one to make another." }));
  });

  it("refuses a computer it does not offer", async () => {
    await fake().usePool({});
    const phone = await device(B_PHONE);
    await phone.send({ t: "make", clientId: "k1", name: "garden", job: "", provider: "elsewhere" });
    await vi.waitFor(() => expect(phone.frames.at(-1)).toEqual({ t: "refused", clientId: "k1", reason: "That computer is not offered here. Reload the page and pick another." }));
  });

  it("places the bot on the computer picked, and fails it with the pool's words when the last slot went first", async () => {
    await fake().usePool({ place: { error: "Fly Sprites is out of stock right now, so this bot cannot be made there.", code: "out_of_stock" } });
    const phone = await device(B_PHONE);
    await phone.send({ t: "make", clientId: "k1", name: "garden", job: "", provider: "sprites" });
    await vi.waitFor(async () => expect((await fake().poolSeen()).find((c) => c.op === "place")).toMatchObject({ account: B, bot: "garden", provider: "sprites" }));
    await vi.waitFor(() => expect(phone.frames.some((f) => f.t === "event" && f.kind === "bot" && f.bot.state === "failed")).toBe(true));
    expect(await runInDurableObject(deskOf(env, B), (_, state) => state.storage.sql.exec("SELECT text FROM chat_messages WHERE role = 'note'").toArray())).toEqual([
      { text: "Could not set up garden: Fly Sprites is out of stock right now, so this bot cannot be made there." },
    ]);
  });
});

describe("a new bot whose first start has to wait", () => {
  const made = async () => (await fake().poolSeen()).filter((c) => c.op === "make");
  const bots = (phone: Device) => phone.frames.flatMap((f) => (f.t === "event" && f.kind === "bot" ? [f.bot] : []));
  const texts = () => runInDurableObject(deskOf(env, B), (_, state) => state.storage.sql.exec("SELECT text FROM chat_messages WHERE role = 'note' ORDER BY id").toArray().map((r) => r.text));
  const inbox = () => runInDurableObject(deskOf(env, B), (_, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM chat_messages WHERE inbox IS NOT NULL").one().n);
  const said = (word: Parameters<MachineSink["machineState"]>[2]) => runInDurableObject(deskOf(env, B), (instance: Desk) => instance.machineState("garden", word));
  const anHourLater = () =>
    runInDurableObject(deskOf(env, B), async (instance: Desk, state) => {
      state.storage.sql.exec("UPDATE projects SET rang_at = rang_at - 3600000");
      await instance.alarm();
    });
  async function making(make: unknown): Promise<Device> {
    await fake().usePool({ make });
    const phone = await device(B_PHONE);
    await phone.send({ t: "make", clientId: "k1", name: "garden", job: "" });
    await vi.waitFor(async () => expect(await made()).toHaveLength(1));
    return phone;
  }

  it("is made whatever the plan runs at once, says what it waits for, and starts when its turn comes", async () => {
    const phone = await making({ kind: "waiting", ahead: 0, behind: "account", share: 3 });
    await vi.waitFor(() => expect(bots(phone).at(-1)).toMatchObject({ state: "making", waiting: 3 }));
    const waits = "garden starts as soon as one of your other bots is done. Up to 3 of your bots run at once, and waiting uses no compute hours.";
    expect(await texts()).toEqual([waits]);
    await anHourLater();
    await vi.waitFor(async () => expect(await made()).toHaveLength(2));
    expect(await texts()).toEqual([waits]);
    await fake().usePool({});
    await said({ kind: "admitted", generation: 1, why: "create" });
    await vi.waitFor(() => expect(bots(phone).at(-1)).not.toHaveProperty("waiting"));
    expect(await made()).toHaveLength(3);
  });

  it("keeps its place when nobody answers about it", async () => {
    const phone = await making({ kind: "waiting", ahead: 0, behind: "cell" });
    await vi.waitFor(() => expect(bots(phone).at(-1)).toMatchObject({ state: "making", queued: true }));
    await fake().usePool({ unavailable: true });
    await anHourLater();
    await vi.waitFor(async () => expect(await made()).toHaveLength(2));
    await fake().usePool({});
    await anHourLater();
    await vi.waitFor(async () => expect(await made()).toHaveLength(3));
    await vi.waitFor(() => expect(bots(phone).at(-1)).not.toHaveProperty("queued"));
    expect(bots(phone).every((bot) => bot.state === "making")).toBe(true);
  });

  it("waits for compute hours when the account has none, and starts by itself once some are back", async () => {
    const message = "This month’s 15 compute hours on Free are used up. Upgrade to Plus to go on now.";
    const phone = await making({ kind: "paused", reason: "plan_limit", message, resetsAt: Date.UTC(2027, 0, 1) });
    await vi.waitFor(() => expect(bots(phone).at(-1)).toMatchObject({ state: "making", paused: true }));
    expect(await texts()).toEqual([`garden is paused. ${message} It starts by itself when your hours reset on Jan 1.`]);
    expect(await inbox()).toBe(1);
    await anHourLater();
    expect(await made()).toHaveLength(1);
    await fake().usePool({});
    await runInDurableObject(deskOf(env, B), (instance: Desk) => instance.hoursBack());
    await vi.waitFor(async () => expect(await made()).toHaveLength(2));
    expect(bots(phone).at(-1)).toMatchObject({ state: "making", paused: false });
    expect(await inbox()).toBe(0);
  });
});
