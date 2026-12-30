// The Bucky app on the owner's computer: how it signs in, what it lends, how a bot's machine gets to it, and what it is
// told to show.
import { env, runDurableObjectAlarm } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desk } from "../src/desk";
import { COMPUTER_SILENT_MS } from "../src/computers";
import { type ToComputer, parseComputerFrame } from "../src/computerwire";
import { PAIRED } from "../src/wire";
import { APP, Box, call, device, fakeWorld, inbox, now, reset, socket, tick } from "./harness";

const MAC = "11111111-2222-4333-8444-555555555555";
const LAPTOP = "99999999-2222-4333-8444-555555555555";

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** The app's own link, on which it says what it lends. */
async function computer(says: Partial<{ id: string; name: string; lends: string[]; ready: boolean }> = {}, query = "") {
  const { ws: link, frames } = await socket("cs_phone", query, "/v1/client/computer");
  const ws = link!;
  const got = frames as ToComputer[];
  let closed: string | null = null;
  ws.addEventListener("close", (e) => void (closed = e.reason));
  const say = async (more: typeof says = {}) => {
    ws.send(JSON.stringify({ t: "computer", id: MAC, name: "Studio", lends: ["network"], ready: true, ...says, ...more }));
    await tick(0);
  };
  await say();
  return { ws, got, say, closed: () => closed };
}

const companions = (box: Box) => box.received.filter((f) => f.t === "companion").map(({ lends, here }) => ({ lends, here }));
const links = (box: Box) => box.received.flatMap((f) => (f.t === "companion-link" ? [f.ticket] : []));
const shown = (d: Awaited<ReturnType<typeof device>>) => d.frames.filter((f) => f.t === "computers").at(-1)?.computers;

describe("the app's sign-in", () => {
  it("takes a code from a signed-in browser and answers with a session of the app's own", async () => {
    const challenge = "2bb80d537b1da3e38bd30361aa855686bde0eacd7162fef6a25fe97bf527a25b"; // SHA-256 of "secret"
    const asked = await call("/v1/client/app/code", { method: "POST", session: "cs_phone", body: JSON.stringify({ challenge }) });
    const { code } = (await asked.json()) as { code: string };
    expect(code).toBe(`owner.${challenge}`);
    expect((await call("/v1/client/app/code", { method: "POST", body: JSON.stringify({ challenge }) })).status).toBe(401);

    const open = (verifier: string, origin: string | null = APP) => call("/v1/client/app/session", { method: "POST", origin, body: JSON.stringify({ code, verifier, device: "Mac app" }) });
    expect((await open("guess")).status).toBe(400);
    expect((await open("secret", "https://evil.example.net")).status).toBe(403);
    const signed = await open("secret");
    const session = "cs2.owner." + "m".repeat(43);
    expect(signed.headers.get("set-cookie")).toBe(`__Host-session=${session}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000`);
    expect(await (await call("/v1/client/me", { session })).json()).toMatchObject({ device: "Mac app" });
  });
});

describe("what a computer lends", () => {
  it("is known to the bots that can use it and to the owner's devices, there or away", async () => {
    const box = await Box.connect("bot-brew", { caps: ["companion"] });
    expect(companions(box)).toEqual([{ lends: [], here: [] }]);
    const phone = await device();
    expect(phone.frames[0]!.computers).toEqual([]);

    const mac = await computer();
    await vi.waitFor(() => expect(companions(box).at(-1)).toEqual({ lends: ["network"], here: ["network"] }));
    expect(shown(phone)).toEqual([{ id: MAC, name: "Studio", lends: ["network"], here: true, seenAt: expect.any(Number) }]);

    await mac.say({ ready: false });
    await vi.waitFor(() => expect(companions(box).at(-1)).toEqual({ lends: ["network"], here: [] }));
    expect(shown(phone)).toMatchObject([{ here: false }]);

    await mac.say();
    await vi.waitFor(() => expect(companions(box).at(-1)).toEqual({ lends: ["network"], here: ["network"] }));
    mac.ws.close(1000, "bye");
    await vi.waitFor(() => expect(companions(box).at(-1)).toEqual({ lends: ["network"], here: [] }));

    const back = await Box.connect("bot-brew", { caps: ["companion"] });
    expect(companions(back)).toEqual([{ lends: ["network"], here: [] }]);
    expect((await device()).frames[0]!.computers).toMatchObject([{ name: "Studio", here: false }]);
  });

  it("is gone once the owner turns it off there, or forgets that computer from another device", async () => {
    const box = await Box.connect("bot-brew", { caps: ["companion"] });
    const phone = await device();
    const mac = await computer();
    const laptop = await computer({ id: LAPTOP, name: "Laptop" });
    await vi.waitFor(() => expect(shown(phone)).toHaveLength(2));

    await laptop.say({ lends: [] });
    await vi.waitFor(() => expect(shown(phone)).toMatchObject([{ name: "Studio" }]));
    await phone.send({ t: "forget-computer", id: MAC });
    await vi.waitFor(() => expect(companions(box).at(-1)).toEqual({ lends: [], here: [] }));
    expect(shown(phone)).toEqual([]);
    expect(mac.got).toEqual([{ t: "forgotten" }]);
    expect(laptop.got).toEqual([]);
  });

  it("is told once per computer, however often its app dials", async () => {
    const phone = await device();
    const before = await computer();
    const after = await computer({ name: "Studio 2" });
    await vi.waitFor(() => expect(before.closed()).toBe("replaced"));
    await tick(10);
    expect(shown(phone)).toMatchObject([{ id: MAC, name: "Studio 2", here: true }]);
    expect(after.closed()).toBeNull();
  });

  it("does not reach a box that cannot use it, and nothing but a computer's word counts", async () => {
    const old = await Box.connect("bot-brew", { caps: ["screen"] });
    await computer();
    expect(companions(old)).toEqual([]);
    for (const wrong of [{ id: "x" }, { name: " " }, { lends: "network" }, { ready: 1 }, { t: "hello" }]) {
      expect(parseComputerFrame(JSON.stringify({ t: "computer", id: MAC, name: "Studio", lends: [], ready: true, ...wrong }))).toBeNull();
    }
    expect(parseComputerFrame("nonsense")).toBeNull();
    expect(parseComputerFrame(JSON.stringify({ t: "computer", id: MAC, name: "Studio", lends: ["network", "kidneys"], ready: true }))?.lends).toEqual(["network"]);
  });

  it("needs a signed-in app", async () => {
    expect((await call("/v1/client/computer", { headers: { upgrade: "websocket" } })).status).toBe(401);
    expect((await call("/v1/client/computer", { session: "cs_phone", origin: "https://evil.example.net", headers: { upgrade: "websocket" } })).status).toBe(403);
    expect((await call("/v1/client/computer", { session: "cs_phone" })).status).toBe(426);
  });
});

describe("the way from a bot's machine to a computer", () => {
  const dial = async (path: string, headers: Record<string, string>) => {
    const res = await exports.default.fetch(new Request(`${APP}${path}`, { headers: { upgrade: "websocket", ...headers } }));
    const got: unknown[] = [];
    res.webSocket?.accept();
    res.webSocket?.addEventListener("message", (e) => void got.push(e.data));
    return { status: res.status, ws: res.webSocket!, got };
  };

  it("is one ticket, which both are given and only they can dial", async () => {
    const box = await Box.connect("bot-brew", { caps: ["companion"] });
    const mac = await computer();
    await box.send({ t: "companion", wants: "network" });
    await vi.waitFor(() => expect(links(box)).toHaveLength(1));
    const ticket = links(box)[0]!;
    expect(ticket).toMatch(/^tc_[A-Za-z0-9_-]{22}$/);
    expect(mac.got).toEqual([{ t: "companion", ticket, wants: "network", bot: { key: expect.stringMatching(/^brew-site-[a-z0-9]+$/), id: "brew-site", name: "brew-site" } }]);

    expect((await dial(`/v1/box/companion/${ticket}`, { authorization: "Bearer bot-seo" })).status).toBe(403);
    expect((await dial(`/v1/client/companion/${ticket}`, { origin: APP })).status).toBe(401);
    expect((await dial(`/v1/client/screen/${ticket}`, { origin: APP, cookie: "__Host-session=cs_phone" })).status).toBe(404);
    const there = await dial(`/v1/client/companion/${ticket}`, { origin: APP, cookie: "__Host-session=cs_phone" });
    const here = await dial(`/v1/box/companion/${ticket}`, { authorization: "Bearer bot-brew" });
    expect([there.status, here.status]).toEqual([101, 101]);
    await vi.waitFor(() => expect(here.got).toEqual([PAIRED]));
    here.ws.send("from the machine");
    await vi.waitFor(() => expect(there.got).toEqual(["from the machine"]));
  });

  it("does not exist while no computer is there to lend", async () => {
    const box = await Box.connect("bot-brew", { caps: ["companion"] });
    await box.send({ t: "companion", wants: "network" });
    await vi.waitFor(() => expect(links(box)).toEqual([null]));
    await computer({ ready: false });
    await box.send({ t: "companion", wants: "network" });
    await vi.waitFor(() => expect(links(box)).toEqual([null, null]));
  });

  it("leads to one that lends what is wanted, and to the same one for as long as it is there", async () => {
    const box = await Box.connect("bot-brew", { caps: ["companion"] });
    const mac = await computer({ lends: ["network", "chrome"] });
    const laptop = await computer({ id: LAPTOP, name: "Laptop", lends: ["chrome"] });
    await mac.say({ lends: ["network", "chrome"] });
    const wanted = async (wants: "network" | "chrome") => {
      const { length } = links(box);
      await box.send({ t: "companion", wants });
      await vi.waitFor(() => expect(links(box)).toHaveLength(length + 1));
      return [mac, laptop].map(({ got }) => got.filter((f) => f.t === "companion").map(({ wants }) => wants));
    };
    expect(await wanted("chrome")).toEqual([["chrome"], []]);
    await mac.say({ ready: false });
    expect(await wanted("chrome")).toEqual([["chrome"], ["chrome"]]);
    expect(await wanted("network")).toEqual([["chrome"], ["chrome"]]);
    expect(links(box).at(-1)).toBeNull();
  });

  it("does not lead to a computer that went away without a word", async () => {
    const started = Date.now();
    const box = await Box.connect("bot-brew", { caps: ["companion"] });
    const phone = await device();
    const mac = await computer();
    await vi.waitFor(() => expect(companions(box).at(-1)?.here).toEqual(["network"]));
    vi.spyOn(Date, "now").mockReturnValue(started + COMPUTER_SILENT_MS + 1000);
    await box.send({ t: "companion", wants: "network" });
    await vi.waitFor(() => expect(links(box)).toEqual([null]));
    expect(companions(box).at(-1)).toEqual({ lends: ["network"], here: [] });
    expect(mac.got).toEqual([]);

    await runDurableObjectAlarm(desk(env));
    await vi.waitFor(() => expect(mac.closed()).toBe("silent"));
    expect(shown(phone)).toMatchObject([{ name: "Studio", here: false }]);
  });
});

describe("what a computer is told to show", () => {
  it("is told of replies the owner did not see, and of each request even when a device shows the bot", async () => {
    const box = await Box.connect("bot-brew");
    const mac = await computer({ lends: [] });
    const phone = await device();
    const finish = async (clientId: string, reply: string, question?: string) => {
      await phone.send({ t: "send", bot: "brew-site", clientId, text: "go" });
      const { turn, session } = box.turns().at(-1)!;
      await box.durable({ t: "accepted", turn });
      await box.durable({ t: "started", turn, session: session.id, at: now() });
      if (question) await box.durable({ t: "ask", turn, question, options: [], multi: false });
      await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply, usage: null, at: now() });
    };
    await phone.send({ t: "focus", bot: "brew-site" });
    await finish("c-1", "Seen as it came.");
    await phone.send({ t: "focus", bot: "brew-site" });
    await tick(5_000);
    expect(mac.got).toEqual([]);
    await phone.send({ t: "focus", bot: null });
    await finish("c-2", "The site is up.");
    await vi.waitFor(() => expect(mac.got.splice(0)).toMatchObject([{ t: "notice", body: "Finished: The site is up." }]));
    await phone.send({ t: "focus", bot: "brew-site" });
    await finish("c-3", "Waiting for you.", "Which account?");
    const { items } = await inbox("?filter=actions");
    await vi.waitFor(() => expect(mac.got).toEqual([{
      t: "notice", bot: "brew-site", title: "brew-site · go", body: "Asks: Which account?",
      url: `/bots/brew-site/tabs/main%3Abrew-site?message=${items[0]!.id}`,
    }]));
  });

  it("is told nothing, nor counted as told, when its app hears of notices another way", async () => {
    const box = await Box.connect("bot-brew");
    const [electron, native] = [await computer({ id: LAPTOP, name: "Laptop" }), await computer({}, "?notices=off")];
    const { devices } = (await (await call("/v1/client/notifications", { session: "cs_phone" })).json()) as { devices: { name: string }[] };
    expect(devices.map(({ name }) => name)).toEqual(["Laptop"]);

    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "c-1", text: "go" });
    const { turn } = box.turns().at(-1)!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "The site is up.", usage: null, at: now() });
    await vi.waitFor(() => expect(electron.got).toMatchObject([{ t: "notice", body: "Finished: The site is up." }]));
    await phone.send({ t: "forget-computer", id: MAC });
    await vi.waitFor(() => expect(native.got).toEqual([{ t: "forgotten" }]));
  });
});
