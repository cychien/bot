// The Desk in phase 2, end to end through the Worker: Telegram's webhook in, a fake Bot API out, a box as a socket the
// spec holds, and the clock under the spec's hand.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Desk, decisionPrompt, desk } from "../src/desk";
import type { Env } from "../src/env";
import { PHASE } from "../src/phase";
import { REPAINT_MS } from "../src/render";
import { Box, type Fake, OWNER, T0, fakeWorld, gateway, message, now, reset, rows, setNow, settle, tick, webhook } from "./harness";

let tg: Fake;

beforeEach(async () => {
  await reset();
  tg = fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const HOUR = 3600_000;
const MIN = 60_000;

/** A connected brew-site with its topic open and the chat's budget spent down; the calls so far are cleared. */
async function project(): Promise<{ box: Box; topic: number }> {
  const box = await Box.connect();
  await tick(0);
  const topic = Number((await rows("SELECT topic FROM projects WHERE name = 'brew-site'"))[0]!.topic);
  await tick(1000);
  tg.calls.length = 0;
  return { box, topic };
}

/** An owner message in the topic, dispatched; returns its turn id, session id, and owner message id. */
async function ask(box: Box, topic: number, text: string, extra: Record<string, unknown> = {}) {
  const update = message(text, topic, extra);
  await webhook(update);
  const turn = box.turns().find((t) => t.turn === `tg:${OWNER}:${update.update_id}`);
  return { turn: `tg:${OWNER}:${update.update_id}`, session: turn?.session.id ?? "", message: update.message.message_id };
}

function methods(): string[] {
  return tg.calls.map((c) => c.method);
}

function texts(method = "sendMessage"): string[] {
  return tg.calls.filter((c) => c.method === method).map((c) => String(c.params.text));
}

describe("phase 2 wiring", () => {
  it("is phase 2 under this project", () => {
    expect(PHASE).toBe(2);
  });

  it("the webhook takes only Telegram (secret) and only the owner", async () => {
    expect((await webhook(message("hi", 0), "wrong")).status).toBe(401);
    const stranger = message("hi", 0);
    stranger.message.from.id = 666;
    const res = await webhook(stranger);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(await rows("SELECT * FROM updates")).toEqual([]);
  });

  it("the owner's message outside the private chat with the bot is dropped: a group's /usage answers nothing", async () => {
    await project();
    for (const chat of [{ id: -100777, type: "supergroup" }, { id: -555, type: "group" }, { id: OWNER, type: "channel" }]) {
      const res = await webhook(message("/usage", 0, { chat }));
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("");
    }
    await tick(5000);
    expect(await rows("SELECT * FROM updates")).toEqual([]);
    expect(tg.calls).toEqual([]);
  });

  it("a box connects only with a bot token, as a WebSocket", async () => {
    const connect = (headers: Record<string, string>) => exports.default.fetch(new Request("https://chat.example/v1/box/connect", { headers }));
    expect((await connect({ upgrade: "websocket" })).status).toBe(401);
    expect((await connect({ upgrade: "websocket", authorization: "Bearer nobody" })).status).toBe(401);
    expect((await connect({ authorization: "Bearer bot-brew" })).status).toBe(426);
  });

  it("a box's first hello makes a project, opens its topic once, and says so in it", async () => {
    const box = await Box.connect();
    await tick(0);
    await tick(1000);
    expect(box.received[0]).toEqual({ t: "welcome", limitedUntil: null });
    const topic = Number((await rows("SELECT topic FROM projects"))[0]!.topic);
    expect(tg.calls.map((c) => [c.method, c.params.name ?? c.params.text, c.params.message_thread_id])).toEqual([
      ["createForumTopic", "brew-site", undefined],
      ["sendMessage", "🟢 brew-site is connected. Messages here run on its Sprite.", topic],
    ]);
    const again = await Box.connect();
    await tick(5000);
    expect(methods().filter((m) => m === "createForumTopic")).toHaveLength(1);
    expect(box.closed).toEqual({ code: 1000, reason: "replaced" });
    expect(again.closed).toBeNull();
    expect(await rows("SELECT name, sprite, topic, url FROM projects")).toEqual([
      { name: "brew-site", sprite: "brew-site", topic, url: "https://brew-site-abc.sprites.app" },
    ]);
  });

  it("a Sprite cannot speak for another Sprite's project", async () => {
    await project();
    const intruder = await Box.connect("bot-seo", { project: "brew-site", sprite: "seo" });
    expect(intruder.closed).toEqual({ code: 1008, reason: "this Sprite cannot speak for that project" });
    const liar = await Box.connect("bot-seo", { project: "seo", sprite: "brew-site" });
    expect(liar.closed?.code).toBe(1008);
  });

  it("a hello whose URL is not its Sprite's own is refused, so the doorbell's Fly token never goes elsewhere", async () => {
    const stranger = await Box.connect("bot-laptop", { project: "laptop", sprite: "laptop", url: "https://attacker.example" });
    expect(stranger.closed).toEqual({ code: 1008, reason: "that URL is not this Sprite's" });
    await project();
    const thief = await Box.connect("bot-brew", { url: "https://brew-site-abc.sprites.app.attacker.example" });
    expect(thief.closed).toEqual({ code: 1008, reason: "that URL is not this Sprite's" });
    thief.ws.close(1000, "done");
    await tick(0);
    await webhook(message("hi", Number((await rows("SELECT topic FROM projects"))[0]!.topic)));
    expect(await rows("SELECT name, url FROM projects")).toEqual([{ name: "brew-site", url: "https://brew-site-abc.sprites.app" }]);
    expect(tg.rings.map((r) => r.url)).toEqual(["https://brew-site-abc.sprites.app/doorbell"]);
  });

  it("a Sprite of the same name in another Fly organization is refused, and the doorbell rings only the owner's", async () => {
    const twin = await Box.connect("bot-brew", { url: "https://brew-site-xyz.sprites.app" });
    expect(twin.closed).toEqual({ code: 1008, reason: "that URL is not this Sprite's" });
    expect(await rows("SELECT name FROM projects")).toEqual([]);
    const { box, topic } = await project();
    await runInDurableObject(desk(env), (_, state) => state.storage.sql.exec("UPDATE projects SET url = 'https://brew-site-xyz.sprites.app'"));
    box.ws.close(1000, "leaving");
    await tick(0);
    await webhook(message("hi", topic));
    expect(tg.rings.map((r) => r.url)).toEqual(["https://brew-site-abc.sprites.app/doorbell"]);
  });

  it("without SPRITES_ORG every hello is refused, and the log names the missing var", async () => {
    const deskEnv = await runInDurableObject(desk(env), (instance) => (instance as unknown as { env: Env }).env);
    deskEnv.SPRITES_ORG = undefined;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const box = await Box.connect();
      expect(box.closed).toEqual({ code: 1008, reason: "chat has no SPRITES_ORG" });
      expect(log.mock.calls.map((c) => JSON.parse(String(c[0])).event)).toEqual(["chat.sprites_org_missing"]);
      expect(String(log.mock.calls[0]![0])).toContain("SPRITES_ORG is not set");
      expect(await rows("SELECT name FROM projects")).toEqual([]);
    } finally {
      deskEnv.SPRITES_ORG = "abc";
    }
  });

  it("a revoked bot token stops being served within five minutes, by the alarm, with nothing else due", async () => {
    const { box, topic } = await project();
    await gateway().revoke("bot-brew");
    await tick(T0 + 5 * MIN - 1 - now());
    expect(box.closed).toBeNull();
    await tick(1);
    expect(box.closed).toEqual({ code: 1008, reason: "bot token revoked" });
    await webhook(message("hi", topic));
    expect(box.turns()).toEqual([]);
    expect(await rows("SELECT state FROM turns")).toEqual([{ state: "queued" }]);
  });

  it("a schedule due in the alarm that closes a revoked link rings the doorbell instead of sending into the closed link", async () => {
    const { box, topic } = await project();
    await webhook(message("/cron add 5 9 * * * check", topic));
    await gateway().revoke("bot-brew");
    await tick(T0 + 5 * MIN - now());
    expect(box.closed).toEqual({ code: 1008, reason: "bot token revoked" });
    expect(box.turns()).toEqual([]);
    const [turn] = await rows("SELECT id, session, state FROM turns");
    expect(turn).toEqual({ id: expect.stringMatching(/^cron:/), session: expect.any(String), state: "queued" });
    expect(tg.rings.map((r) => [r.at - T0, r.body])).toEqual([[5 * MIN, { warm: { id: turn!.session, fresh: true } }]]);
  });

  it("a revoked bot token is checked again before a frame is taken once five minutes have passed", async () => {
    const { box, topic } = await project();
    const t = await ask(box, topic, "hi");
    await box.durable({ t: "accepted", turn: t.turn });
    await gateway().revoke("bot-brew");
    setNow(now() + 5 * MIN);
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "forged", usage: null, at: now() });
    expect(box.closed).toEqual({ code: 1008, reason: "bot token revoked" });
    expect(box.acks()).toEqual([1]);
    expect(await rows("SELECT state, reply FROM turns")).toEqual([{ state: "accepted", reply: null }]);
  });

  it("a bot token the gateway cannot check closes the link, and the box's next dial is checked afresh", async () => {
    const { box } = await project();
    const outage = vi.spyOn(env.GATEWAY, "machineToken").mockRejectedValue(new Error("gateway unreachable"));
    await tick(5 * MIN);
    expect(box.closed).toEqual({ code: 1011, reason: "cannot check the bot token" });
    outage.mockRestore();
    const again = await Box.connect();
    await tick(5 * MIN);
    expect(again.closed).toBeNull();
  });

  it("a topic the bot could not open is retried by the alarm", async () => {
    tg.fail("createForumTopic", { status: 500, description: "Internal Server Error" });
    await Box.connect();
    await tick(0);
    expect(await rows("SELECT topic FROM projects")).toEqual([{ topic: null }]);
    await tick(30_000);
    expect(await rows("SELECT topic FROM projects")).toEqual([{ topic: expect.any(Number) }]);
  });
});

describe("turns", () => {
  it("acknowledged in the webhook's answer, dispatched over the link, deduped on Telegram's retry", async () => {
    const { box, topic } = await project();
    const update = message("fix the build", topic);
    const res = await webhook(update);
    expect(await res.json()).toEqual({ method: "setMessageReaction", chat_id: OWNER, message_id: update.message.message_id, reaction: [{ type: "emoji", emoji: "👀" }] });
    expect(box.turns()).toEqual([{ t: "turn", turn: `tg:${OWNER}:${update.update_id}`, session: { id: expect.any(String), fresh: true }, text: "fix the build" }]);
    await webhook(update);
    expect(box.turns()).toHaveLength(1);
    expect(await rows("SELECT COUNT(*) AS n FROM turns")).toEqual([{ n: 1 }]);
  });

  it("painted as it runs: status, draft, progress no faster than REPAINT_MS, then reply, final status, reaction", async () => {
    const { box, topic } = await project();
    const t = await ask(box, topic, "fix the build");
    const id = t.session.slice(0, 4);
    await box.durable({ t: "accepted", turn: t.turn });
    const started = await box.durable({ t: "started", turn: t.turn, session: t.session, at: now() });
    expect(box.acks()).toEqual([1, 2]);
    expect(tg.calls).toEqual([
      {
        method: "sendMessage",
        at: T0 + 1000,
        params: {
          chat_id: OWNER,
          message_thread_id: topic,
          text: `⚙️ Working · ${id}`,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          reply_parameters: { message_id: t.message, allow_sending_without_reply: true },
          disable_notification: true,
        },
      },
    ]);
    await box.send({ t: "started", seq: started, turn: t.turn, session: t.session, at: now() });
    await box.send({ t: "progress", turn: t.turn, steps: [{ kind: "text", text: "Looking at CI." }] });
    expect(tg.calls).toHaveLength(1);
    await tick(1000);
    expect(tg.calls[1]).toMatchObject({ method: "sendMessageDraft", at: T0 + 2000, params: { chat_id: OWNER, message_thread_id: topic, text: "Looking at CI." } });
    await tick(350);
    expect(tg.calls).toHaveLength(2);
    await tick(150);
    expect(tg.calls[2]).toMatchObject({ method: "editMessageText", at: T0 + 2500, params: { text: `⚙️ Working · ${id}\n• 💬 Looking at CI.` } });
    await box.send({ t: "progress", turn: t.turn, steps: [{ kind: "tool", name: "Bash", summary: "npm test" }] });
    await tick(1000);
    expect(tg.calls).toHaveLength(3);
    await tick(500);
    expect(tg.calls[3]).toMatchObject({ method: "editMessageText", at: T0 + 4000, params: { text: `⚙️ Working · ${id}\n• 💬 Looking at CI.\n• Bash npm test` } });
    await box.durable({
      t: "finished",
      turn: t.turn,
      outcome: { kind: "done" },
      reply: "Fixed it.\n\n```sh\nnpm test\n```",
      usage: { apiEquivalentUsd: 0.42, inputTokens: 1200, outputTokens: 2100, cacheReadTokens: 10000, cacheCreationTokens: 100, durationMs: 72000 },
      at: T0 + 1000 + 72_000,
    });
    await tick(1000);
    await tick(1000);
    await tick(1000);
    expect(tg.calls.slice(4).map((c) => [c.method, c.params.text ?? c.params.reaction, c.at])).toEqual([
      ["sendMessage", 'Fixed it.\n\n<pre><code class="language-sh">npm test</code></pre>', T0 + 5000],
      ["editMessageText", `✅ Done · ${id} · 1m12s · $0.42 · 11.3k in · 2.1k out`, T0 + 6000],
      ["setMessageReaction", [{ type: "emoji", emoji: "✅" }], T0 + 7000],
    ]);
    await tick(60_000);
    expect(tg.calls).toHaveLength(7);
    expect(await rows("SELECT settled FROM turns")).toEqual([{ settled: 1 }]);
  });

  it("the webhook answers at once while Telegram holds the painting of another turn", async () => {
    const { box, topic } = await project();
    const a = await ask(box, topic, "one");
    await box.durable({ t: "started", turn: a.turn, session: a.session, at: now() });
    await box.send({ t: "progress", turn: a.turn, steps: [{ kind: "tool", name: "Bash", summary: "npm test" }] });
    const release = tg.hang("editMessageText");
    setNow(now() + REPAINT_MS);
    const update = message("two", topic);
    const answer = exports.default.fetch(
      new Request("https://chat.example/telegram/webhook", {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": "hook-secret", "content-type": "application/json" },
        body: JSON.stringify(update),
      }),
    );
    const first = await Promise.race([answer, new Promise<"held">((r) => setTimeout(() => r("held"), 500))]);
    expect(await runInDurableObject(desk(env), (_, state) => state.storage.getAlarm())).toBe(now() + 30_000);
    release();
    await settle();
    expect(first).not.toBe("held");
    expect(await (first as Response).json()).toEqual({ method: "setMessageReaction", chat_id: OWNER, message_id: update.message.message_id, reaction: [{ type: "emoji", emoji: "👀" }] });
    expect(methods()).toEqual(["sendMessage", "editMessageText"]);
  });

  it("a 429 waits its retry_after, and the call is made again then", async () => {
    const { box, topic } = await project();
    const t = await ask(box, topic, "hi");
    tg.fail("sendMessage", { status: 429, description: "Too Many Requests: retry after 3", retry_after: 3 });
    await box.durable({ t: "started", turn: t.turn, session: t.session, at: now() });
    expect(tg.calls).toEqual([]);
    await tick(2999);
    expect(tg.calls).toEqual([]);
    await tick(1);
    expect(methods()).toEqual(["sendMessage"]);
  });

  it("the budget spends on final replies first, then cards, then new status, then progress", async () => {
    const { box, topic } = await project();
    const a = await ask(box, topic, "first");
    await webhook(message("/new", topic));
    await tick(1000);
    const b = await ask(box, topic, "second");
    expect(b.session).not.toBe(a.session);
    await box.durable({ t: "started", turn: a.turn, session: a.session, at: now() });
    await tick(1000);
    tg.calls.length = 0;
    await box.send({ t: "progress", turn: a.turn, steps: [{ kind: "tool", name: "Read", summary: "a.ts" }] });
    await tick(1000);
    expect(methods()).toEqual(["editMessageText"]);
    tg.calls.length = 0;
    await box.durable({ t: "started", turn: b.turn, session: b.session, at: now() });
    await desk(env).notice({ kind: "ticket", ticket: "t_9", machine: "brew-site", session: a.session, operation: "dataforseo.keywords", priceUsd: 0.05, detail: "", approveUrl: "https://gw/approve/t_9" });
    await box.durable({ t: "finished", turn: a.turn, outcome: { kind: "done" }, reply: "Done.", usage: null, at: now() });
    expect(tg.calls).toEqual([]);
    for (let i = 0; i < 6; i++) await tick(1000);
    expect(tg.calls.map((c) => [c.method, String(c.params.text ?? "").split("\n")[0]])).toEqual([
      ["sendMessage", "Done."],
      ["editMessageText", `✅ Done · ${a.session.slice(0, 4)} · 2s`],
      ["setMessageReaction", ""],
      ["sendMessage", "💳 <b>Approve a paid call?</b>"],
      ["sendMessage", `⚙️ Working · ${b.session.slice(0, 4)}`],
    ]);
  });

  it("a follow-up continues the session, a reply to an older session's message resumes it, /new starts fresh", async () => {
    const { box, topic } = await project();
    const a = await ask(box, topic, "one");
    await box.durable({ t: "accepted", turn: a.turn });
    await box.durable({ t: "started", turn: a.turn, session: a.session, at: now() });
    await box.durable({ t: "finished", turn: a.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
    for (let i = 0; i < 3; i++) await tick(1000);
    const statusOfA = (await rows("SELECT message_id FROM messages WHERE session = ? ORDER BY message_id", a.session))[0]!.message_id;
    const follow = await ask(box, topic, "two");
    expect(box.turns().at(-1)!.session).toEqual({ id: a.session, fresh: false });
    await box.durable({ t: "finished", turn: follow.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
    await webhook(message("/new", topic));
    const fresh = await ask(box, topic, "three");
    expect(box.turns().at(-1)!.session.fresh).toBe(true);
    expect(fresh.session).not.toBe(a.session);
    await box.durable({ t: "finished", turn: fresh.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
    const back = await ask(box, topic, "back to the first", { reply_to_message: { message_id: statusOfA } });
    expect(box.turns().at(-1)).toMatchObject({ turn: back.turn, session: { id: a.session, fresh: false } });
  });

  it("one turn per session on the wire: the next waits for the finish", async () => {
    const { box, topic } = await project();
    const a = await ask(box, topic, "one");
    const b = await ask(box, topic, "two");
    expect(box.turns().map((t) => t.turn)).toEqual([a.turn]);
    await box.durable({ t: "accepted", turn: a.turn });
    await box.durable({ t: "finished", turn: a.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
    expect(box.turns().map((t) => t.turn)).toEqual([a.turn, b.turn]);
  });

  it("frames resent after a reconnect are acked again and change nothing", async () => {
    const { box, topic } = await project();
    const t = await ask(box, topic, "hi");
    await box.send({ t: "accepted", seq: 1, turn: t.turn });
    await box.send({ t: "started", seq: 2, turn: t.turn, session: t.session, at: now() });
    await box.send({ t: "accepted", seq: 1, turn: t.turn });
    await box.send({ t: "started", seq: 2, turn: t.turn, session: t.session, at: now() });
    await tick(5000);
    expect(box.acks()).toEqual([1, 2, 1, 2]);
    expect(methods()).toEqual(["sendMessage"]);
    expect(await rows("SELECT state FROM turns")).toEqual([{ state: "started" }]);
  });

  it("a turn still sent when the link dropped goes again on the next hello, and nothing else does", async () => {
    const { box, topic } = await project();
    const t = await ask(box, topic, "hi");
    box.ws.close(1000, "gone");
    await tick(0);
    const next = await Box.connect();
    expect(next.turns()).toEqual([{ t: "turn", turn: t.turn, session: { id: t.session, fresh: true }, text: "hi" }]);
    await next.durable({ t: "accepted", turn: t.turn });
    const third = await Box.connect();
    expect(third.turns()).toEqual([]);
  });

  it("a limited turn replayed after its limit reset pauses nothing", async () => {
    const { box, topic } = await project();
    const t = await ask(box, topic, "one");
    const finishedAt = now();
    await box.durable({ t: "accepted", turn: t.turn });
    setNow(finishedAt + 2 * HOUR);
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "limited", until: finishedAt + HOUR }, reply: "", usage: null, at: finishedAt });
    const next = await ask(box, topic, "two");
    expect(box.turns().map((t) => t.turn)).toContain(next.turn);
  });

  it("a turn left sent by a dropped link while another session hit the usage limit goes again when the limit ends", async () => {
    const { box, topic } = await project();
    const a = await ask(box, topic, "one");
    await webhook(message("/new", topic));
    const b = await ask(box, topic, "two");
    const until = T0 + 2 * HOUR;
    await box.durable({ t: "accepted", turn: b.turn });
    await box.durable({ t: "finished", turn: b.turn, outcome: { kind: "limited", until }, reply: "", usage: null, at: now() });
    box.ws.close(1000, "gone");
    await tick(0);
    const next = await Box.connect();
    expect(next.received[0]).toEqual({ t: "welcome", limitedUntil: until });
    expect(next.turns()).toEqual([]);
    expect(await rows("SELECT id, state FROM turns ORDER BY queued_at, rowid")).toEqual([
      { id: a.turn, state: "sent" },
      { id: b.turn, state: "finished" },
    ]);
    await tick(until - now());
    expect(next.turns()).toEqual([{ t: "turn", turn: a.turn, session: { id: a.session, fresh: true }, text: "one" }]);
  });

  it("/stop asks the box to stop the running turn", async () => {
    const { box, topic } = await project();
    const t = await ask(box, topic, "long job");
    await box.durable({ t: "started", turn: t.turn, session: t.session, at: now() });
    await webhook(message("/stop", topic));
    expect(box.received.filter((f) => f.t === "stop")).toEqual([{ t: "stop", session: t.session }]);
    await tick(1000);
    expect(texts()).toContain(`Stopping session ${t.session.slice(0, 4)}.`);
  });
});

describe("waking a Sprite", () => {
  it("rings the doorbell with the session to warm, retries every 15 s three times, then says so once", async () => {
    const { box, topic } = await project();
    box.ws.close(1000, "leaving");
    await tick(0);
    const t = await webhook(message("hi", topic));
    expect(t.status).toBe(200);
    const session = String((await rows("SELECT session FROM turns"))[0]!.session);
    expect(tg.rings).toEqual([
      { url: "https://brew-site-abc.sprites.app/doorbell", auth: "Bearer sprites-token", body: { warm: { id: session, fresh: true } }, at: T0 + 1000 },
    ]);
    expect(methods()).toEqual(["sendChatAction"]);
    await tick(14_999);
    expect(tg.rings).toHaveLength(1);
    await tick(1);
    await tick(15_000);
    expect(tg.rings.map((r) => r.at - T0)).toEqual([1000, 16_000, 31_000]);
    await tick(15_000);
    await tick(15_000);
    expect(tg.rings).toHaveLength(3);
    expect(texts()).toEqual(["📴 brew-site's Sprite did not answer its doorbell; the message waits until its box connects."]);
    const back = await Box.connect();
    expect(back.turns()).toEqual([{ t: "turn", turn: expect.stringMatching(/^tg:/), session: { id: session, fresh: true }, text: "hi" }]);
  });

  it("keeps a project's Sprite warm: a ring every 4 minutes for an hour after its last activity, none while connected", async () => {
    const { box, topic } = await project();
    const t = await ask(box, topic, "hi");
    await tick(6 * MIN);
    expect(tg.rings).toEqual([]);
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
    const finishedAt = now();
    await box.send({ t: "leaving" });
    box.ws.close(1000, "leaving");
    for (let i = 0; i < 17; i++) await tick(4 * MIN);
    expect(tg.rings.map((r) => (r.at - finishedAt) / MIN)).toEqual([4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 60]);
    expect(tg.rings.every((r) => JSON.stringify(r.body) === '{"warm":null}')).toBe(true);
  });
});

describe("schedules", () => {
  it("/cron add fires a new session at its time, once however often the alarm runs, and missed fires collapse", async () => {
    const { box, topic } = await project();
    await webhook(message("/cron add 0 9 * * * daily report", topic));
    await tick(1000);
    const [schedule] = await rows("SELECT id, cron, text, project FROM schedules");
    expect(schedule).toEqual({ id: expect.any(String), cron: "0 9 * * *", text: "daily report", project: "brew-site" });
    expect(texts()).toEqual([`⏰ Schedule <code>${schedule!.id}</code>: 0 9 * * * in brew-site, a new session each time. Next: Dec 8 09:00.`]);
    const fire1 = Date.UTC(2093, 11, 8, 1, 0);
    await tick(fire1 - now() - 1);
    expect(box.turns()).toEqual([]);
    await tick(1);
    expect(box.turns()).toEqual([{ t: "turn", turn: `cron:${schedule!.id}:${fire1}`, session: { id: expect.any(String), fresh: true }, text: "daily report" }]);
    await tick(1000);
    expect(box.turns()).toHaveLength(1);
    box.ws.close(1000, "away");
    const fire4 = Date.UTC(2093, 11, 11, 1, 0);
    await tick(fire4 + HOUR - now());
    const next = await Box.connect();
    expect((await rows("SELECT id FROM turns WHERE id LIKE 'cron:%' ORDER BY id")).map((r) => r.id)).toEqual([`cron:${schedule!.id}:${fire1}`, `cron:${schedule!.id}:${fire4}`]);
    expect(next.turns().map((t) => t.turn)).toEqual([`cron:${schedule!.id}:${fire1}`, `cron:${schedule!.id}:${fire4}`]);
  });

  it("/cron list and /cron rm, and a cron that does not parse", async () => {
    const { topic } = await project();
    await webhook(message("/cron add 61 9 * * * x", topic));
    await tick(1000);
    await webhook(message("/cron add 30 8 * * 1-5 standup notes", topic));
    await tick(1000);
    const id = String((await rows("SELECT id FROM schedules"))[0]!.id);
    await webhook(message("/cron list", 0));
    await tick(1000);
    await webhook(message(`/cron rm ${id}`, 0));
    await tick(1000);
    await webhook(message(`/cron rm ${id}`, 0));
    await tick(1000);
    expect(texts()).toEqual([
      "That cron does not parse: minute: 61 is outside 0-59.",
      `⏰ Schedule <code>${id}</code>: 30 8 * * 1-5 in brew-site, a new session each time. Next: Dec 8 08:30.`,
      `<b>Schedules</b>\n• <code>${id}</code> 30 8 * * 1-5 in brew-site · next Dec 8 08:30\n  standup notes`,
      `Schedule <code>${id}</code> removed.`,
      `No schedule <code>${id}</code>.`,
    ]);
  });
});

describe("cards and commands", () => {
  it("an approval card in the asking session's topic, once; the decision edits it and wakes the idle session", async () => {
    const { box, topic } = await project();
    const t = await ask(box, topic, "buy keywords");
    await box.durable({ t: "accepted", turn: t.turn });
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "Waiting for approval.", usage: null, at: now() });
    for (let i = 0; i < 3; i++) await tick(1000);
    tg.calls.length = 0;
    const notice = { kind: "ticket", ticket: "t_1", machine: "brew-site", session: t.session, operation: "dataforseo.keywords", priceUsd: 0.05, detail: "50 keywords", approveUrl: "https://gw/approve/t_1" } as const;
    await desk(env).notice(notice);
    await desk(env).notice(notice);
    await tick(1000);
    const card = "💳 <b>Approve a paid call?</b>\n<code>dataforseo.keywords</code> · $0.05\n50 keywords\nfrom brew-site";
    expect(tg.calls).toEqual([
      {
        method: "sendMessage",
        at: expect.any(Number),
        params: {
          chat_id: OWNER,
          message_thread_id: topic,
          text: card,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          reply_markup: { inline_keyboard: [[{ text: "Approve with passkey", url: "https://gw/approve/t_1" }]] },
        },
      },
    ]);
    await desk(env).notice({ kind: "decided", id: "t_1", status: "approved", session: t.session });
    await tick(1000);
    expect(tg.calls[1]).toMatchObject({ method: "editMessageText", params: { text: `${card}\n\n✅ Approved`, reply_markup: { inline_keyboard: [] } } });
    expect(box.turns().at(-1)).toEqual({
      t: "turn",
      turn: "notice:t_1",
      session: { id: t.session, fresh: false },
      text: decisionPrompt({ kind: "decided", id: "t_1", status: "approved", session: t.session }),
    });
  });

  it("a card for a busy session wakes nothing, and one from an unknown Sprite goes to the general topic", async () => {
    const { box, topic } = await project();
    const t = await ask(box, topic, "work");
    await box.durable({ t: "accepted", turn: t.turn });
    await desk(env).notice({ kind: "grant", grant: "g_1", machine: "laptop", session: null, label: "SEO run", capUsd: 5, commands: 0, approveUrl: "https://gw/g_1" });
    await tick(1000);
    expect(tg.calls.at(-1)).toMatchObject({ params: { chat_id: OWNER, text: "💳 <b>Allow a run budget?</b>\nSEO run · up to $5.00\nfrom laptop" } });
    expect(tg.calls.at(-1)!.params.message_thread_id).toBeUndefined();
    await desk(env).notice({ kind: "ticket", ticket: "t_2", machine: "brew-site", session: t.session, operation: "op", priceUsd: 1, detail: "", approveUrl: "https://gw/t_2" });
    await desk(env).notice({ kind: "decided", id: "t_2", status: "denied", session: t.session });
    expect(box.turns().map((x) => x.turn)).toEqual([t.turn]);
  });

  it("/usage reads telemetry and the gateway for today", async () => {
    const { topic } = await project();
    await webhook(message("/usage", topic));
    await tick(1000);
    expect(texts()).toEqual([
      "<b>Today</b>\nModel: $1.23 API-equivalent · 45 requests · 3 sessions · 12.3k in · 4.6k out\nCalls: 12 (1 failed, 0 uncertain)\n• dataforseo.keywords 8 · $0.40\nCharged: $0.52 (grants $0.40, tickets $0.12)\nOpen grants:\n• g_1 active · $0.40 of $5.00",
    ]);
  });

  it("/status, /project list, a prompt outside any topic, and a misused /project", async () => {
    const { box, topic } = await project();
    await webhook(message("/status", topic));
    await tick(1000);
    const t = await ask(box, topic, "hi");
    await box.durable({ t: "started", turn: t.turn, session: t.session, at: now() });
    await tick(72_000);
    tg.calls.length = 0;
    await webhook(message("/status", topic));
    await webhook(message("/project list", 0));
    await webhook(message("hello?", 0));
    await webhook(message("/project new site", 0));
    for (let i = 0; i < 4; i++) await tick(1000);
    expect(texts()).toEqual([
      `<b>Projects</b>\n• brew-site: connected · last active Dec 7 09:00\nThis topic: session ${t.session.slice(0, 4)}, running for 1m12s.`,
      "<b>Projects</b>\n• brew-site: connected · last active Dec 7 09:00",
      "Send messages in a project's topic. /project list shows the projects.",
      "Projects are made by services/sprites (project new &lt;name&gt;); a project's topic appears here when its Sprite first connects. /project list shows them.",
    ]);
  });

  it("the usage limit: the next message is acknowledged ⏳ and waits, told once, and runs when it lifts", async () => {
    const { box, topic } = await project();
    const t = await ask(box, topic, "one");
    const until = T0 + 2 * HOUR;
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "limited", until }, reply: "", usage: null, at: now() });
    await tick(5000);
    tg.calls.length = 0;
    const res = await webhook(message("two", topic));
    expect(((await res.json()) as { reaction: { emoji: string }[] }).reaction[0]!.emoji).toBe("⏳");
    await webhook(message("/new", topic));
    await webhook(message("three", topic));
    for (let i = 0; i < 3; i++) await tick(1000);
    expect(box.turns()).toHaveLength(1);
    expect(texts()).toEqual(["⏳ The usage limit lasts until Dec 7 11:00; this runs then.", "The next message starts a new session."]);
    await tick(until - now());
    expect(box.turns().map((x) => x.text)).toEqual(["one", "two", "three"]);
  });
});

describe("land work", () => {
  const SANDBOX = "cychien/land-sandbox";

  async function landProject(): Promise<{ box: Box; topic: number }> {
    const box = await Box.connect("bot-brew", { repos: [SANDBOX, "cychien/brew"] });
    await tick(0);
    const topic = Number((await rows("SELECT topic FROM projects WHERE name = 'brew-site'"))[0]!.topic);
    await tick(1000);
    tg.calls.length = 0;
    return { box, topic };
  }

  const lands = (box: Box) => box.received.filter((f) => f.t === "land").length;

  it("a hello's repositories are the project's, and land work for one of them goes to its linked box at once", async () => {
    const { box } = await landProject();
    expect(await rows("SELECT repos, land_due FROM projects")).toEqual([{ repos: JSON.stringify([SANDBOX, "cychien/brew"]), land_due: null }]);
    await desk(env).landWork(["cychien/other"]);
    expect(lands(box)).toBe(0);
    await desk(env).landWork(["Cychien/Land-Sandbox"]);
    await settle();
    expect(lands(box)).toBe(1);
    expect(await rows("SELECT land_due FROM projects")).toEqual([{ land_due: null }]);
    expect(tg.rings).toEqual([]);
  });

  it("land work for a Sprite that is not linked rings its doorbell, retries, and is sent on the box's hello", async () => {
    const { box } = await landProject();
    box.ws.close(1000, "leaving");
    await tick(0);
    await desk(env).landWork([SANDBOX]);
    await settle();
    expect(tg.rings.map((r) => [r.url, r.body])).toEqual([["https://brew-site-abc.sprites.app/doorbell", { warm: null }]]);
    await desk(env).landWork([SANDBOX]);
    await settle();
    expect(tg.rings).toHaveLength(1);
    await tick(15_000);
    expect(tg.rings).toHaveLength(2);
    const back = await Box.connect("bot-brew", { repos: [SANDBOX] });
    expect(lands(back)).toBe(1);
    expect(await rows("SELECT land_due FROM projects")).toEqual([{ land_due: null }]);
    await tick(15_000);
    expect(tg.rings).toHaveLength(2);
  });

  it("while the usage limit holds, land work waits and goes when the limit lifts", async () => {
    const { box } = await landProject();
    await runInDurableObject(desk(env), (_, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('limited_until', ?)", String(now() + 10 * MIN));
    });
    await desk(env).landWork([SANDBOX]);
    await settle();
    expect(lands(box)).toBe(0);
    await tick(10 * MIN);
    expect(lands(box)).toBe(1);
  });

  it("each land event is a note in the project's topic, once however often its frame is sent, and is acked each time", async () => {
    const { box, topic } = await landProject();
    const event = { t: "landed", id: "e-1", pr: "cychien/land-sandbox#12", text: "cychien/land-sandbox#12: CI failed; an agent is fixing it <attempt 1 of 2>." };
    const first = await box.durable(event);
    const again = await box.durable(event);
    await tick(1000);
    expect(box.acks()).toEqual(expect.arrayContaining([first, again]));
    const notes = tg.calls.filter((c) => c.method === "sendMessage");
    expect(notes.map((c) => [c.params.message_thread_id, c.params.text])).toEqual([
      [topic, "cychien/land-sandbox#12: CI failed; an agent is fixing it &lt;attempt 1 of 2&gt;."],
    ]);
    expect(notes[0]!.params.parse_mode).toBe("HTML");
  });

  it("a land event before the project's topic is open is a note in the chat itself, naming the project", async () => {
    tg.fail("createForumTopic", { status: 500, description: "Internal Server Error" });
    const box = await Box.connect("bot-brew", { repos: [SANDBOX] });
    await tick(0);
    expect(await rows("SELECT topic FROM projects")).toEqual([{ topic: null }]);
    tg.calls.length = 0;
    await box.durable({ t: "landed", id: "e-2", pr: "cychien/land-sandbox#12", text: "cychien/land-sandbox#12: fixed" });
    await tick(1000);
    const notes = tg.calls.filter((c) => c.method === "sendMessage");
    expect(notes.map((c) => [c.params.message_thread_id, c.params.text])).toEqual([[undefined, "<b>brew-site</b>: cychien/land-sandbox#12: fixed"]]);
  });

  it("/stop also asks the box to stop its land agents, even with no turn running", async () => {
    const { box, topic } = await landProject();
    await webhook(message("/stop", topic));
    expect(box.received.filter((f) => f.t === "land-stop")).toEqual([{ t: "land-stop" }]);
    await tick(1000);
    expect(texts()).toContain("No turn is running here; any land fix running is asked to stop.");
  });

  it("an object made before land work gets its new columns once, keeping its projects", async () => {
    await landProject();
    await runInDurableObject(desk(env), (_, state) => {
      const sql = state.storage.sql;
      sql.exec("ALTER TABLE projects DROP COLUMN land_due");
      sql.exec("ALTER TABLE projects DROP COLUMN repos");
      new Desk(state, env as unknown as Env);
      new Desk(state, env as unknown as Env);
      expect(sql.exec("SELECT name, repos, land_due FROM projects").toArray()).toEqual([{ name: "brew-site", repos: "[]", land_due: null }]);
    });
  });
});
