// The owner's chat client through the Worker: sign-in through the gateway, the session cookie, and the client socket.
// A browser that is not signed in gets nothing but 401s.
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Box, type Fake, fakeWorld, now, reset, rows, tick } from "./harness";

const APP = "https://app.example.com";

let tg: Fake;

beforeEach(async () => {
  await reset();
  tg = fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function call(path: string, init: RequestInit & { session?: string; origin?: string | null } = {}) {
  const headers = new Headers(init.headers);
  if (init.session) headers.set("cookie", `__Host-session=${init.session}`);
  if (init.origin !== null) headers.set("origin", init.origin ?? APP);
  if (init.body !== undefined) headers.set("content-type", "application/json");
  return exports.default.fetch(new Request(`${APP}${path}`, { ...init, headers }));
}

async function socket(session: string) {
  const res = await call("/v1/client/connect", { session, headers: { upgrade: "websocket" } });
  if (res.status !== 101 || !res.webSocket) return { status: res.status, frames: [] as unknown[], ws: null };
  res.webSocket.accept();
  const frames: unknown[] = [];
  res.webSocket.addEventListener("message", (e) => frames.push(JSON.parse(String(e.data))));
  return { status: 101, frames, ws: res.webSocket };
}

describe("a browser that is not signed in", () => {
  it("is refused by every client route and the socket, whatever cookie it makes up", async () => {
    for (const [path, method] of [
      ["/v1/client/me", "GET"],
      ["/v1/client/connect", "GET"],
      ["/v1/client/session", "DELETE"],
      ["/v1/client/anything", "GET"],
    ] as const) {
      expect((await call(path, { method })).status, `${method} ${path}`).toBe(401);
      expect((await call(path, { method, session: "cs_made-up" })).status, `${method} ${path} with a made-up cookie`).toBe(401);
    }
    expect(await (await call("/v1/client/me")).json()).toEqual({ error: "signed out" });
    expect((await socket("cs_made-up")).status).toBe(401);
  });

  it("cannot sign in from another site's page", async () => {
    const res = await call("/v1/client/session/options", { method: "POST", origin: "https://evil.example.net" });
    expect(res.status).toBe(403);
    expect((await call("/v1/client/session", { method: "POST", origin: null, body: JSON.stringify({ challengeId: "ch_sign_in", response: { ok: true } }) })).status).toBe(403);
  });

  it("gets a session cookie only from a passkey the gateway verified", async () => {
    const options = await call("/v1/client/session/options", { method: "POST" });
    expect(await options.json()).toEqual({ challengeId: "ch_sign_in", options: { rpId: "example.com" } });
    const refused = await call("/v1/client/session", { method: "POST", body: JSON.stringify({ challengeId: "ch_sign_in", response: { ok: false } }) });
    expect(refused.status).toBe(400);
    expect(refused.headers.get("set-cookie")).toBeNull();
    const signed = await call("/v1/client/session", { method: "POST", body: JSON.stringify({ challengeId: "ch_sign_in", response: { ok: true }, device: "Mac Chrome" }) });
    expect(signed.status).toBe(200);
    expect(signed.headers.get("set-cookie")).toBe("__Host-session=cs_signed_in; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000");
    expect(await (await call("/v1/client/me", { session: "cs_signed_in" })).json()).toEqual({ device: "Mac Chrome" });
  });

  it("enrolls a first passkey only with the owner's code", async () => {
    const wrong = await call("/v1/client/enroll/options", { method: "POST", body: JSON.stringify({ code: "NOPE" }) });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toEqual({ error: "That code is wrong or expired." });
    const options = await call("/v1/client/enroll/options", { method: "POST", body: JSON.stringify({ code: "GOODCODE" }) });
    expect(await options.json()).toEqual({ challengeId: "ch_enroll", options: { rp: { id: "example.com" } } });
    const enrolled = await call("/v1/client/enroll", { method: "POST", body: JSON.stringify({ challengeId: "ch_enroll", response: { ok: true }, device: "iPhone Safari" }) });
    expect(enrolled.headers.get("set-cookie")).toContain("__Host-session=cs_enrolled;");
  });
});

describe("a signed-in device", () => {
  it("opens the socket only from the client's own page and gets the bot list", async () => {
    expect((await call("/v1/client/connect", { session: "cs_phone", origin: "https://evil.example.net", headers: { upgrade: "websocket" } })).status).toBe(403);
    const box = await Box.connect();
    await tick(0);
    const phone = await socket("cs_phone");
    expect(phone.status).toBe(101);
    phone.ws!.send(JSON.stringify({ t: "hello", since: null }));
    await vi.waitFor(() => expect(phone.frames).toHaveLength(1));
    expect(phone.frames).toMatchObject([{ t: "snapshot", bots: [{ id: "brew-site", name: "brew-site", online: true }], messages: [], turns: [] }]);
    void box;
  });

  it("is signed out everywhere by signing out, and its socket closes once the session is rechecked", async () => {
    const phone = await socket("cs_phone");
    let closed: number | null = null;
    phone.ws!.addEventListener("close", (e) => {
      closed = e.code;
    });
    const out = await call("/v1/client/session", { method: "DELETE", session: "cs_phone" });
    expect(out.headers.get("set-cookie")).toBe("__Host-session=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0");
    expect((await call("/v1/client/me", { session: "cs_phone" })).status).toBe(401);
    await tick(5 * 60_000 + 1);
    phone.ws!.send(JSON.stringify({ t: "hello", since: null }));
    await vi.waitFor(() => expect(closed).toBe(1008));
    expect(phone.frames).toEqual([]);
  });
});

describe("the client's files", () => {
  it("are not served for /v1 paths the Worker does not know", async () => {
    expect((await call("/v1/nothing")).status).toBe(404);
  });
});

/** A signed-in device's socket that keeps every frame and says hello. */
async function device(session = "cs_phone", since: number | null = null) {
  const d = await socket(session);
  if (!d.ws) throw new Error(`socket answered ${d.status}`);
  d.ws.send(JSON.stringify({ t: "hello", since }));
  await vi.waitFor(() => expect(d.frames.length).toBeGreaterThan(0));
  return {
    frames: d.frames as Record<string, any>[],
    send: async (frame: unknown) => {
      d.ws!.send(JSON.stringify(frame));
      await tick(0);
    },
    close: () => d.ws!.close(1000, "bye"),
    events: () => (d.frames as Record<string, any>[]).filter((f) => f.t === "event"),
  };
}

const MIN = 60_000;

describe("chatting with a bot", () => {
  it("shows a message sent on one device, and its streaming reply, on every device", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device("cs_phone");
    const mac = await signedInDevice("Mac Chrome");
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "Make the hero blue" });
    await vi.waitFor(() => expect(phone.frames.some((f) => f.t === "sent")).toBe(true));
    const sent = phone.frames.find((f) => f.t === "sent")!;
    expect(sent).toMatchObject({ clientId: "m1", message: { bot: "brew-site", role: "owner", text: "Make the hero blue", turn: "c:m1", clientId: "m1" } });
    await vi.waitFor(() => expect(mac.events().some((e) => e.kind === "message")).toBe(true));
    expect(mac.events().find((e) => e.kind === "message")!.message).toEqual(sent.message);
    expect(box.turns()).toEqual([{ t: "turn", turn: "c:m1", session: { id: expect.any(String), fresh: true }, text: "Make the hero blue" }]);

    await box.durable({ t: "accepted", turn: "c:m1" });
    await box.durable({ t: "started", turn: "c:m1", session: box.turns()[0]!.session.id, at: now() });
    await box.send({ t: "delta", turn: "c:m1", text: "Making it" } as never);
    await box.send({ t: "progress", turn: "c:m1", steps: [{ kind: "tool", name: "Edit", summary: "hero.css" }] });
    await box.send({ t: "delta", turn: "c:m1", text: "Making it blue." } as never);
    for (const d of [phone, mac]) {
      await vi.waitFor(() => expect(d.frames.filter((f) => f.t === "delta").map((f) => f.text)).toEqual(["Making it", "Making it blue."]));
      expect(d.frames.filter((f) => f.t === "step")).toEqual([{ t: "step", turn: "c:m1", bot: "brew-site", steps: [{ kind: "tool", name: "Edit", summary: "hero.css" }] }]);
    }
    await box.durable({ t: "finished", turn: "c:m1", outcome: { kind: "done" }, reply: "The hero is blue now.", usage: null, at: now() });
    for (const d of [phone, mac]) {
      await vi.waitFor(() => expect(d.events().filter((e) => e.kind === "message").map((e) => [e.message.role, e.message.text, e.message.outcome])).toEqual([
        ["owner", "Make the hero blue", null],
        ["bot", "The hero is blue now.", { kind: "done" }],
      ]));
      expect(d.events().filter((e) => e.kind === "turn").map((e) => e.turn.state)).toEqual(["queued", "sent", "accepted", "started", "finished"]);
    }
    await tick(5000);
    expect(tg.calls.map((c) => c.method)).toEqual(["createForumTopic", "sendMessage"]);
    expect(tg.calls[1]!.params.text).toBe("🟢 brew-site is connected. Messages here run on its Sprite.");
  });

  it("takes a message once however often a device resends it, and refuses one for a bot that does not exist", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "hi" });
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "hi" });
    await vi.waitFor(() => expect(phone.frames.filter((f) => f.t === "sent")).toHaveLength(2));
    expect(await rows("SELECT role, text FROM chat_messages")).toEqual([{ role: "owner", text: "hi" }]);
    expect(box.turns()).toHaveLength(1);
    await phone.send({ t: "send", bot: "nobody", clientId: "m2", text: "hi" });
    await vi.waitFor(() => expect(phone.frames.at(-1)).toEqual({ t: "refused", clientId: "m2", reason: "There is no bot named nobody." }));
  });

  it("stops the running turn, and a new conversation starts a fresh session after a divider", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "long job" });
    const first = box.turns()[0]!;
    await box.durable({ t: "accepted", turn: "c:m1" });
    await box.durable({ t: "started", turn: "c:m1", session: first.session.id, at: now() });
    await phone.send({ t: "stop", bot: "brew-site" });
    expect(box.received.filter((f) => f.t === "stop")).toEqual([{ t: "stop", session: first.session.id }]);
    await box.durable({ t: "finished", turn: "c:m1", outcome: { kind: "stopped" }, reply: "", usage: null, at: now() });
    await phone.send({ t: "fresh", bot: "brew-site" });
    await phone.send({ t: "send", bot: "brew-site", clientId: "m2", text: "start over" });
    await vi.waitFor(() => expect(box.turns()).toHaveLength(2));
    expect(box.turns()[1]!.session.fresh).toBe(true);
    expect(box.turns()[1]!.session.id).not.toBe(first.session.id);
    expect((await rows("SELECT role, text, outcome FROM chat_messages ORDER BY id")).map((r) => [r.role, r.text, r.outcome])).toEqual([
      ["owner", "long job", null],
      ["bot", "", '{"kind":"stopped"}'],
      ["divider", "", null],
      ["owner", "start over", null],
    ]);
  });

  it("catches a device up event by event after a gap, and from a snapshot with the running turn when it has nothing", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "one" });
    await vi.waitFor(() => expect(phone.events().length).toBeGreaterThan(0));
    const seen = phone.events().at(-1)!.seq as number;
    phone.close();
    await box.durable({ t: "accepted", turn: "c:m1" });
    await box.durable({ t: "started", turn: "c:m1", session: box.turns()[0]!.session.id, at: now() });
    await box.send({ t: "progress", turn: "c:m1", steps: [{ kind: "text", text: "Thinking" }] });

    const back = await device("cs_phone", seen);
    await vi.waitFor(() => expect(back.frames.at(-1)?.t).toBe("ready"));
    expect(back.frames.map((f) => (f.t === "event" ? `${f.kind}:${f.kind === "turn" ? f.turn.state : ""}` : f.t))).toEqual(["turn:accepted", "turn:started", "ready"]);
    expect(back.frames.every((f, i, all) => i === 0 || f.t === "ready" || f.seq > all[i - 1]!.seq)).toBe(true);

    const fresh = await device("cs_phone", null);
    expect(fresh.frames[0]).toMatchObject({
      t: "snapshot",
      bots: [{ id: "brew-site", online: true }],
      messages: [{ role: "owner", text: "one" }],
      turns: [{ id: "c:m1", state: "started", steps: [{ kind: "text", text: "Thinking" }] }],
    });
    const ahead = await device("cs_phone", 10_000);
    expect(ahead.frames[0]!.t).toBe("snapshot");
  });

  it("serves older messages page by page to a signed-in device only", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    for (let i = 1; i <= 3; i++) await phone.send({ t: "send", bot: "brew-site", clientId: `m${i}`, text: `n${i}` });
    void box;
    const ids = (await rows("SELECT id FROM chat_messages ORDER BY id")).map((r) => Number(r.id));
    const page = await call(`/v1/client/bots/brew-site/messages?before=${ids[2]}&limit=1`, { session: "cs_phone" });
    expect(((await page.json()) as { messages: { text: string }[] }).messages.map((m) => m.text)).toEqual(["n2"]);
    expect((await call("/v1/client/bots/brew-site/messages")).status).toBe(401);
  });

  it("tells every device when a bot goes offline and when it is back", async () => {
    const box = await Box.connect();
    await tick(0);
    const phone = await device();
    box.ws.close(1000, "leaving");
    await vi.waitFor(() => expect(phone.events().filter((e) => e.kind === "bot").map((e) => e.bot.online)).toEqual([false]));
    await Box.connect();
    await vi.waitFor(() => expect(phone.events().filter((e) => e.kind === "bot").map((e) => e.bot.online)).toEqual([false, true]));
  });

  it("says in the chat, within a minute, that a bot whose Sprite does not answer could not be reached", async () => {
    const box = await Box.connect();
    await tick(0);
    box.ws.close(1000, "leaving");
    await tick(0);
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "hi" });
    for (let waited = 0; waited < MIN; waited += 15_000) await tick(15_000);
    expect(tg.rings).toHaveLength(3);
    await vi.waitFor(() => expect(phone.events().filter((e) => e.kind === "message").map((e) => [e.message.role, e.message.text])).toEqual([
      ["owner", "hi"],
      ["note", "Could not reach brew-site. Its message waits; send another to try again."],
    ]));
  });
});

/** A second device, signed in through the passkey route so its session is its own. */
async function signedInDevice(name: string) {
  const res = await call("/v1/client/session", { method: "POST", body: JSON.stringify({ challengeId: "ch_sign_in", response: { ok: true }, device: name }) });
  const cookie = /__Host-session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
  return device(cookie);
}
