// The Desk's own rules end to end through the Worker: a box as a socket the spec holds, the owner's phone as a client
// socket, the doorbells faked, and the clock under the spec's hand.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Desk, decisionPrompt, desk } from "../src/desk";
import type { Env } from "../src/env";
import { type BotId, FOUNDER } from "../../gateway/src/identity";
import type { IdleAnswer, MachineSink } from "../../gateway/src/machine";
import { mainTab } from "../src/model";
import type { DeskFrame } from "../src/wire";
import { subscriber } from "./push";
import { APP, Box, type Device, T0, type World, call, device, fakeWorld, fallSilent, gateway, inbox, now, reset, rows, setNow, settle, tick, wakes, withCoding } from "./harness";

let world: World;
let phone: Device;
let sent = 0;

beforeEach(async () => {
  await reset();
  world = fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const HOUR = 3600_000;
const MIN = 60_000;
const SANDBOX = "cychien/land-sandbox";

/** A connected brew-site, and the owner's phone signed in. */
async function project(repos: string[] = []): Promise<Box> {
  const box = await Box.connect("bot-brew", { repos });
  await tick(0);
  phone = await device();
  return box;
}

/** The owner's message to brew-site from the phone; its turn id and, once the box has it, its session id. */
async function ask(box: Box, text: string, tab?: string): Promise<{ turn: string; session: string }> {
  const clientId = `m${++sent}`;
  await phone.send({ t: "send", bot: "brew-site", ...(tab ? { tab } : {}), clientId, text });
  const turn = `c:${clientId}`;
  const row = (await rows("SELECT session FROM turns WHERE id = ?", turn))[0];
  return { turn, session: box.turns().find((t) => t.turn === turn)?.session.id ?? String(row?.session ?? "") };
}

/** The owner's + : a new session of brew-site; its tab id. */
async function newSession(): Promise<string> {
  const tab = `new-${++sent}`;
  await phone.send({ t: "tab", op: "open", bot: "brew-site", tab });
  return tab;
}

const notes = () => phone.lines("brew-site").filter(([role]) => role === "note").map(([, text]) => text);

describe("boxes", () => {
  it("holds retirement until the dispatched turn finishes, then queues work across the switch", async () => {
    const box = await project();
    const { turn } = await ask(box, "first");
    expect(box.turns()).toHaveLength(1);
    await box.send({ t: "retire" });
    expect(box.closed).toBeNull();
    await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "answer", at: now(), usage: null });
    await box.send({ t: "retire" });
    await vi.waitFor(() => expect(box.closed?.code).toBe(4010));
    const next = await ask(box, "second");
    const successor = await Box.connect();
    await tick(0);
    expect(successor.turns().map((f) => f.turn)).toEqual([next.turn]);
    expect(notes()).toEqual([]);
  });

  it("connect only with a bot token, as a WebSocket", async () => {
    const connect = (headers: Record<string, string>) => exports.default.fetch(new Request("https://chat.example/v1/box/connect", { headers }));
    expect((await connect({ upgrade: "websocket" })).status).toBe(401);
    expect((await connect({ upgrade: "websocket", authorization: "Bearer nobody" })).status).toBe(401);
    expect((await connect({ authorization: "Bearer bot-brew" })).status).toBe(426);
  });

  it("a box's first hello makes a bot, and a second link of the same Sprite replaces the first", async () => {
    const box = await Box.connect();
    await tick(0);
    expect(box.received[0]).toEqual({ t: "welcome", limitedUntil: null });
    const again = await Box.connect();
    await tick(5000);
    expect(box.closed).toEqual({ code: 1000, reason: "replaced" });
    expect(again.closed).toBeNull();
    expect(await rows("SELECT name, sprite, url FROM projects")).toEqual([{ name: "brew-site", sprite: "brew-site", url: "https://http--brew-site--default--bot-979.sprites.app" }]);
  });

  it("a Sprite cannot speak for another Sprite's bot", async () => {
    await project();
    const intruder = await Box.connect("bot-seo", { project: "brew-site", sprite: "seo" });
    expect(intruder.closed).toEqual({ code: 1008, reason: "this Sprite cannot speak for that project" });
    const liar = await Box.connect("bot-seo", { project: "seo", sprite: "brew-site" });
    expect(liar.closed?.code).toBe(1008);
  });

  it("a hello whose URL is not its Sprite's own is refused, so the pool gets the original machine", async () => {
    const stranger = await Box.connect("bot-laptop", { project: "laptop", sprite: "laptop", url: "https://attacker.example" });
    expect(stranger.closed).toEqual({ code: 1008, reason: "that URL is not this Sprite's" });
    await project();
    const thief = await Box.connect("bot-brew", { url: "https://http--brew-site--default--bot-979.sprites.app.attacker.example" });
    expect(thief.closed).toEqual({ code: 1008, reason: "that URL is not this Sprite's" });
    await thief.leave(1000, "done");
    await tick(0);
    await ask(thief, "hi");
    expect(await rows("SELECT name, url FROM projects")).toEqual([{ name: "brew-site", url: "https://http--brew-site--default--bot-979.sprites.app" }]);
    expect((await wakes()).map((r) => r.origin)).toEqual(["https://http--brew-site--default--bot-979.sprites.app"]);
  });

  it("a Sprite of the same name in another organization is refused, and the doorbell rings only the owner's", async () => {
    const twin = await Box.connect("bot-brew", { url: "https://brew-site-xyz.sprites.app" });
    expect(twin.closed).toEqual({ code: 1008, reason: "that URL is not this Sprite's" });
    expect(await rows("SELECT name FROM projects")).toEqual([]);
    const box = await project();
    await runInDurableObject(desk(env), (_, state) => state.storage.sql.exec("UPDATE projects SET url = 'https://brew-site-xyz.sprites.app'"));
    await box.leave(1000, "leaving");
    await tick(0);
    await ask(box, "hi");
    expect((await wakes()).map((r) => r.origin)).toEqual(["https://http--brew-site--default--bot-979.sprites.app"]);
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
      deskEnv.SPRITES_ORG = "bot-979";
    }
  });

  it("renews only the same bot on a running conversation without losing its reply", async () => {
    const box = await project();
    const { turn } = await ask(box, "hi");
    await box.durable({ t: "accepted", turn });
    await box.send({ t: "renew", token: "bks1.k.owner.brew-site.1.machine.123.sig" });
    await gateway().revoke("bot-brew");
    await tick(5 * MIN);
    expect(box.closed).toBeNull();
    await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "done", usage: null, at: now() });
    expect(box.acks()).toEqual([1, 2]);
    await box.send({ t: "renew", token: "bks1.k.owner.seo.1.machine.123.sig" });
    expect(box.closed?.code).toBe(1008);
  });

  it("a revoked bot token stops being served within five minutes, by the alarm, which keeps the owner's devices linked", async () => {
    const box = await project();
    await gateway().revoke("bot-brew");
    await tick(T0 + 5 * MIN - 1 - now());
    expect(box.closed).toBeNull();
    await tick(1);
    expect(box.closed).toEqual({ code: 1008, reason: "bot token revoked" });
    const before = phone.frames.length;
    await phone.send({ t: "hello", since: null });
    await vi.waitFor(() => expect(phone.frames.length).toBeGreaterThan(before));
    await ask(box, "hi");
    expect(box.turns()).toEqual([]);
    expect(await rows("SELECT state FROM turns")).toEqual([{ state: "queued" }]);
  });

  it("a revoked bot token is checked again before a frame is taken once five minutes have passed", async () => {
    const box = await project();
    const t = await ask(box, "hi");
    await box.durable({ t: "accepted", turn: t.turn });
    await gateway().revoke("bot-brew");
    setNow(now() + 5 * MIN);
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "forged", usage: null, at: now() });
    expect(box.closed).toEqual({ code: 1008, reason: "bot token revoked" });
    expect(box.acks()).toEqual([1]);
    expect(await rows("SELECT state, reply FROM turns")).toEqual([{ state: "accepted", reply: null }]);
  });

  it("a bot token the gateway cannot check closes the link, and the box's next dial is checked afresh", async () => {
    const box = await project();
    const outage = vi.spyOn(env.GATEWAY, "identify").mockRejectedValue(new Error("gateway unreachable"));
    await tick(5 * MIN);
    expect(box.closed).toEqual({ code: 1011, reason: "cannot check the bot token" });
    outage.mockRestore();
    const again = await Box.connect();
    await tick(5 * MIN);
    expect(again.closed).toBeNull();
  });

  it("a bot from before tabs keeps its whole chat in its main tab, and its next message continues the conversation it had", async () => {
    const box = await project();
    const t = await ask(box, "hi");
    await box.durable({ t: "accepted", turn: t.turn });
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "hello", usage: null, at: now() });
    await runInDurableObject(desk(env), (_, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE sessions SET tab = NULL");
      sql.exec("UPDATE chat_messages SET tab = NULL");
      sql.exec("DELETE FROM settings WHERE key = 'tabs_migrated'");
      sql.exec("DELETE FROM tabs");
      sql.exec("UPDATE projects SET current = ?", t.session);
      new Desk(state, env as unknown as Env);
      expect(sql.exec("SELECT id, bot, title, current, main, closed_at FROM tabs").toArray()).toEqual([
        { id: "main:brew-site", bot: "brew-site", title: "hi", current: t.session, main: 1, closed_at: null },
      ]);
      expect(sql.exec("SELECT DISTINCT tab FROM chat_messages").toArray()).toEqual([{ tab: "main:brew-site" }]);
      expect(sql.exec("SELECT DISTINCT tab FROM sessions").toArray()).toEqual([{ tab: "main:brew-site" }]);
    });
    const next = await ask(box, "again");
    expect(next.session).toBe(t.session);
  });

  it("an object made while Telegram ran loses its tables and columns once, keeping its bots, sessions, and turns", async () => {
    const box = await project();
    const t = await ask(box, "hi");
    await runInDurableObject(desk(env), (_, state) => {
      const sql = state.storage.sql;
      for (const table of ["updates", "messages", "cards", "notes", "schedules", "budget"]) sql.exec(`CREATE TABLE ${table} (id INTEGER)`);
      sql.exec("ALTER TABLE projects ADD COLUMN chat INTEGER NOT NULL DEFAULT 1001");
      sql.exec("ALTER TABLE projects ADD COLUMN topic INTEGER");
      for (const column of ["message INTEGER", "shown TEXT NOT NULL DEFAULT '{}'", "painted_at INTEGER", "settled INTEGER NOT NULL DEFAULT 0"]) sql.exec(`ALTER TABLE turns ADD COLUMN ${column}`);
      sql.exec("CREATE INDEX turns_open ON turns (settled, state)");
      sql.exec("CREATE INDEX context_missing ON context_documents(bot,part,id) WHERE vector IS NULL");
      new Desk(state, env as unknown as Env);
      new Desk(state, env as unknown as Env);
      const tables = sql.exec("SELECT name FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").toArray().map((r) => r.name);
      expect(tables).toEqual([
        "ability_activity",
        "ability_setup",
        "asks",
        "automations",
        "automations_due",
        "automations_event",
        "avatars",
        "bot_storage",
        "chat_files",
        "chat_messages",
        "chat_messages_automation",
        "chat_messages_blockers",
        "chat_messages_bot",
        "chat_messages_connection",
        "chat_messages_context",
        "chat_messages_inbox_by_id",
        "chat_messages_inbox_turn",
        "chat_messages_runs",
        "chat_messages_tab",
        "chat_messages_unread",
        "chat_messages_waiting",
        "chat_task_files",
        "chat_task_parent",
        "chat_task_tab",
        "checks",
        "checks_bot",
        "computers",
        "config_current",
        "config_versions",
        "connections",
        "connections_address",
        "context_catalog",
        "context_documents",
        "context_missing_kind",
        "deleted_event_runs",
        "events",
        "file_copies",
        "file_grants",
        "harness_sessions",
        "land_events",
        "large_files",
        "message_terms",
        "message_terms_at",
        "message_terms_config",
        "message_terms_data",
        "message_terms_docsize",
        "message_terms_idx",
        "native_messages",
        "outbox",
        "outbox_due",
        "owner_uploads",
        "owner_uploads_due",
        "pending_by_project",
        "pending_by_session",
        "projects",
        "push_subs",
        "recent_activity",
        "retired_bot_ids",
        "sessions",
        "sessions_tab",
        "sessions_terminal",
        "settings",
        "setup_asks",
        "tabs",
        "tabs_bot",
        "tabs_listed",
        "tabs_open",
        "tabs_runs",
        "turns",
        "turns_session",
        "untold",
        "upload_requests",
        "worktrees",
      ]);
      const columns = (table: string) => sql.exec(`SELECT name FROM pragma_table_info('${table}')`).toArray().map((r) => r.name);
      expect(columns("projects")).not.toContain("chat");
      expect(columns("projects")).not.toContain("topic");
      expect(columns("turns")).toEqual(["id", "session", "project", "text", "state", "outcome", "reply", "usage", "queued_at", "started_at", "finished_at", "steps", "timing", "attachments", "artifacts", "reseed", "harness", "unattended", "asks_first", "handoff_through", "steer_target", "send_now", "writer_epoch", "info", "info_told", "reply_to", "silent_completion", "inbox", "alert", "origin", "stalled", "stopping", "retry_at", "report_to", "tell", "team", "others_at", "wait"]);
      expect(sql.exec("SELECT id, session, state, silent_completion, alert FROM turns").toArray()).toEqual([{ id: t.turn, session: t.session, state: "sent", silent_completion: 0, alert: null }]);
      expect(sql.exec("SELECT name FROM projects").toArray()).toEqual([{ name: "brew-site" }]);
    });
  });
});

describe("turn latency", () => {
  const telemetry = () => env.TELEMETRY as unknown as { drain(): Promise<import("../../telemetry/src/contract").LatencyRecord[]>; failNext(): Promise<void> };

  it("uses separate clocks, receives one sample from the sender and omits prompts and identifiers", async () => {
    const box = await project();
    const other = await device();
    await telemetry().drain();
    const { turn, session } = await ask(box, "private question");
    await tick(100);
    await box.durable({ t: "accepted", turn });
    await tick(15);
    await box.durable({ t: "started", turn, session, at: now() + 5000 });
    await tick(990);
    const timing = { process: "reused", intakeMs: 1, startedMs: 16, firstTextMs: 900, firstToolMs: null, completeMs: 1007 };
    await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "private answer", at: now() + 5000, usage: null, timing });
    const frame = { t: "timing", clientId: turn.slice(2), timing: { ack: 24, accepted: 122, started: 137, first_text: 1035, first_tool: null, complete: 1127, secret: "ignored extra" } };
    await other.send(frame);
    await phone.send({ ...frame, timing: { ...frame.timing, started: -1 } });
    await phone.send(frame);
    await phone.send(frame);
    const samples = await telemetry().drain();
    expect(samples).toHaveLength(2);
    const server = samples.find((s) => s.event === "chat.turn")!;
    expect(server).toMatchObject({ account: "owner", bot: "brew-site", durationMs: 1105, success: true, attrs: {
      process: "reused", sent_ms: 0, accepted_ms: 100, started_ms: 115, box_started_ms: 16, box_first_text_ms: 900,
    } });
    expect(samples.find((s) => s.event === "chat.browser")).toMatchObject({ durationMs: 1127, attrs: { sample: server.attrs.sample, started_ms: 137, first_text_ms: 1035 } });
    for (const fragment of [session, turn, "private", "ignored extra"]) expect(JSON.stringify(samples)).not.toContain(fragment);
    expect(await rows("SELECT timing FROM turns WHERE id = ?", turn)).toEqual([{ timing: null }]);
  });

  it("finishes and acknowledges the reply even when the telemetry write fails", async () => {
    const box = await project();
    await telemetry().failNext();
    const { turn } = await ask(box, "question");
    const seq = await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "answer", at: now(), usage: null });
    expect(phone.lines("brew-site").at(-1)).toEqual(["bot", "answer"]);
    expect(box.received).toContainEqual({ t: "ack", seq });
  });

  it("keeps the original dispatch time across retries and accepts legacy or malformed optional timings", async () => {
    const box = await project();
    await telemetry().drain();
    const { turn } = await ask(box, "question");
    await box.leave(1000, "retry");
    await tick(90);
    const again = await Box.connect();
    await tick(25);
    await again.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "answer", at: now(), usage: null, timing: { process: "reused", intakeMs: -1 } });
    expect(phone.lines("brew-site").at(-1)).toEqual(["bot", "answer"]);
    expect(await telemetry().drain()).toMatchObject([{ durationMs: 115, attrs: { replayed: true, process: "unknown", sent_ms: 0, started_ms: null } }]);
  });
});

describe("turns", () => {
  it("preserves a long native response across storage rows and reconnects", async () => {
    const box = await project();
    const { turn } = await ask(box, "long response");
    const reply = "x".repeat(256 * 1024 - 1) + "🔎" + "大段原文\n".repeat(55_000) + "完整結尾";
    await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply, at: now(), usage: null });
    const messages = phone.lines("brew-site").filter(([role]) => role === "bot").map(([, text]) => text);
    expect(messages.length).toBeGreaterThan(1);
    expect(messages.join("")).toBe(reply);
    expect(messages.every(text => text === new TextDecoder().decode(new TextEncoder().encode(text)))).toBe(true);
    const reloaded = await device();
    const snapshot = reloaded.frames.find(frame => frame.t === "snapshot")!;
    const saved = snapshot.messages.filter((m: { turn: string; role: string }) => m.turn === turn && m.role === "bot");
    expect(saved.map((m: { text: string }) => m.text).join("")).toBe(reply);
  });

  it("a follow-up continues the session, and a new tab starts a fresh one", async () => {
    const box = await project();
    const a = await ask(box, "one");
    await box.durable({ t: "accepted", turn: a.turn });
    await box.durable({ t: "finished", turn: a.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
    const follow = await ask(box, "two");
    expect(box.turns().at(-1)).toMatchObject({ turn: follow.turn, session: { id: a.session, fresh: false } });
    await box.durable({ t: "finished", turn: follow.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
    const fresh = await ask(box, "three", await newSession());
    expect(box.turns().at(-1)!.session.fresh).toBe(true);
    expect(fresh.session).not.toBe(a.session);
  });

  it("one turn per session on the wire: the next waits for the finish", async () => {
    const box = await project();
    const a = await ask(box, "one");
    const b = await ask(box, "two");
    expect(box.turns().map((t) => t.turn)).toEqual([a.turn]);
    await box.durable({ t: "accepted", turn: a.turn });
    await box.durable({ t: "finished", turn: a.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
    expect(box.turns().map((t) => t.turn)).toEqual([a.turn, b.turn]);
  });

  it("sends inline skills in the Box command format for new and steered turns, keeping the original conversation", async () => {
    const box = await Box.connect("bot-brew", { caps: ["config", "steer"], harnesses: ["codex"] });
    await withCoding();
    const sync = box.received.filter(f => f.t === "sync").at(-1)!;
    await box.send({ t: "synced", rev: sync.rev, ok: true, detail: null });
    phone = await device();
    await phone.send({ t: "harness", bot: "brew-site", harness: "codex" });
    const text = "再幫我調整一下，隨便的 comment 都行 /pull-request";
    const first = await ask(box, text);
    expect(box.turns()[0]?.text).toBe("/pull-request 再幫我調整一下，隨便的 comment 都行");
    await box.durable({ t: "started", ...first, at: now() });
    const more = "順便 /verify 這個修改";
    await ask(box, more);
    expect(box.received.find(f => f.t === "steer")).toMatchObject({ target: first.turn, text: "/verify 順便 這個修改" });
    expect(phone.lines("brew-site").filter(([role]) => role === "owner")).toEqual([["owner", text], ["owner", more]]);
  });

  it.each(["claude", "codex"] as const)("accepts steering confirmed by a capable %s session in order, with one reply and one copy in handoff", async (harness) => {
    const box = await Box.connect("bot-brew", { caps: ["steer"], harnesses: ["claude", "codex"] });
    phone = await device();
    await phone.send({ t: "harness", bot: "brew-site", harness });
    const first = await ask(box, "Today in Yonghe?");
    const second = await ask(box, "Compare with yesterday.");
    const offers = () => box.received.filter(f => f.t === "steer");
    expect(offers()).toEqual([]);
    await box.durable({ t: "started", ...first, at: now() });
    expect(offers()).toMatchObject([{ ...second, target: first.turn, text: "Compare with yesterday." }]);
    const third = await ask(box, "In Celsius.");
    expect(offers()).toHaveLength(1);
    const accepted = { t: "steered", ...second, target: first.turn, at: now() } as const;
    const seq = await box.durable(accepted);
    await box.send({ ...accepted, seq });
    expect(offers().at(-1)).toMatchObject({ ...third, target: first.turn, text: "In Celsius." });
    await box.durable({ ...accepted, ...third });
    await box.durable({ t: "finished", turn: first.turn, outcome: { kind: "done" }, reply: "Warmer.", usage: null, at: now() });
    expect(box.turns()).toHaveLength(1);
    expect(await rows("SELECT harness FROM turns WHERE id = ?", second.turn)).toEqual([{ harness }]);
    expect(phone.lines("brew-site").filter(([role]) => role === "bot")).toEqual([["bot", "Warmer."]]);
    expect(await rows("SELECT state FROM turns WHERE state != 'finished'")).toEqual([]);
    expect(await rows("SELECT text, context_seq FROM chat_messages WHERE role IN ('owner','bot') ORDER BY context_seq")).toEqual([
      { text: "Today in Yonghe?", context_seq: 1 }, { text: "Compare with yesterday.", context_seq: 2 },
      { text: "In Celsius.", context_seq: 3 }, { text: "Warmer.", context_seq: 4 },
    ]);
  });

  it.each([
    { active: "codex", caps: [] },
    { active: "claude", caps: ["steer"] },
  ] as const)("queues follow-ups when the box or the active $active turn cannot steer", async ({ active, caps }) => {
    const box = await Box.connect("bot-brew", { caps: [...caps], harnesses: ["claude", "codex"] });
    phone = await device();
    await phone.send({ t: "harness", bot: "brew-site", harness: active });
    const first = await ask(box, "one");
    await box.durable({ t: "started", ...first, at: now() });
    if (active === "claude") await phone.send({ t: "model", bot: "brew-site", tab: null, model: "gpt-5.5", effort: null, harness: "codex" });
    const second = await ask(box, "two");
    expect(box.received.filter(f => f.t === "steer")).toEqual([]);
    await box.durable({ t: "steered", ...second, target: first.turn, at: now() });
    await box.durable({ t: "finished", turn: first.turn, outcome: { kind: "done" }, reply: "one", usage: null, at: now() });
    expect(box.turns().at(-1)).toMatchObject({ turn: second.turn, text: "two", session: { harness: "codex" } });
  });

  it("keeps an unconfirmed steer queued across reconnect, then dispatches it normally if the target finishes", async () => {
    const hello = { caps: ["steer"], harnesses: ["codex" as const] };
    const box = await Box.connect("bot-brew", hello);
    phone = await device();
    await phone.send({ t: "harness", bot: "brew-site", harness: "codex" });
    const first = await ask(box, "one");
    await box.durable({ t: "started", ...first, at: now() });
    const second = await ask(box, "two");
    expect(box.received.find(f => f.t === "steer")).toMatchObject({ ...second, target: first.turn });
    const again = await Box.connect("bot-brew", hello);
    expect(again.received.find(f => f.t === "steer")).toMatchObject({ ...second, target: first.turn });
    await again.durable({ t: "steered", ...second, target: "c:other", at: now() });
    await again.durable({ t: "finished", turn: first.turn, outcome: { kind: "done" }, reply: "one", usage: null, at: now() });
    expect(again.turns()).toMatchObject([{ turn: second.turn, text: "two" }]);
  });

  describe("what the owner writes while a turn runs", () => {
    const hello = { caps: ["config", "steer", "steer-now"], harnesses: ["claude" as const] };
    const offers = (box: Box) => box.received.flatMap((f) => (f.t === "steer" ? [[f.turn, f.target]] : []));
    const orders = (box: Box) => box.received.filter((f) => f.t === "steer-now" || f.t === "stop" || f.t === "turn");
    const views = (turn: string) => phone.events().flatMap((e) => (e.kind === "turn" && e.turn.id === turn ? [[e.turn.state, e.turn.sendNow ?? false]] : []));
    const outcomeOf = async (turn: string) => JSON.parse(String((await rows("SELECT outcome FROM turns WHERE id = ?", turn))[0]!.outcome));
    const running = async (caps = hello) => {
      const box = await Box.connect("bot-brew", caps);
      phone = await device();
      const first = await ask(box, "build it");
      await box.durable({ t: "started", ...first, at: now() });
      return { box, first };
    };

    it("is offered to it as it comes, and what it read is not run again", async () => {
      const { box, first } = await running();
      const second = await ask(box, "in English");
      const third = await ask(box, "and shorter");
      expect(offers(box)).toEqual([[second.turn, first.turn], [third.turn, first.turn]]);
      await box.durable({ t: "steered", ...third, target: first.turn, at: now() });
      await box.durable({ t: "steered", ...second, target: first.turn, at: now() });
      await box.durable({ t: "finished", turn: first.turn, outcome: { kind: "done" }, reply: "Done.", usage: null, at: now() });
      expect(box.turns()).toHaveLength(1);
      expect(offers(box)).toHaveLength(2);
      expect(await rows("SELECT state FROM turns WHERE state != 'finished'")).toEqual([]);
    });

    it("becomes the next turn, all of it, when that turn ended before it read any", async () => {
      const { box, first } = await running();
      const second = await ask(box, "in English");
      const third = await ask(box, "and shorter");
      await box.durable({ t: "finished", turn: first.turn, outcome: { kind: "done" }, reply: "Done.", usage: null, at: now() });
      await box.durable({ t: "accepted", turn: second.turn });
      await box.durable({ t: "started", ...second, at: now() });
      await box.durable({ t: "steered", ...third, target: second.turn, at: now() });
      expect(box.turns().map((t) => t.turn)).toEqual([first.turn, second.turn]);
      expect(await rows("SELECT id FROM turns WHERE state != 'finished'")).toEqual([{ id: second.turn }]);
    });

    it("goes back to the page that stops the turn, and never runs", async () => {
      const { box, first } = await running();
      const laptop = await device();
      const second = await ask(box, "in English");
      const third = await ask(box, "and shorter");
      await phone.send({ t: "stop", bot: "brew-site", tab: null, clientId: "stop-1" });
      for (const page of [phone, laptop]) {
        expect(page.events().filter((e) => e.kind === "unsent").map((e) => [e.message.text, e.by])).toEqual([["and shorter", "stop-1"], ["in English", "stop-1"]]);
      }
      expect(await rows("SELECT text FROM chat_messages WHERE role = 'owner'")).toEqual([{ text: "build it" }]);
      await box.durable({ t: "steered", ...second, target: first.turn, at: now() });
      await box.durable({ t: "finished", turn: first.turn, outcome: { kind: "stopped" }, reply: "Half of it", usage: null, at: now() });
      expect(orders(box).map((f) => f.t)).toEqual(["turn", "stop"]);
      expect(await rows("SELECT id, state FROM turns WHERE state != 'finished'")).toEqual([]);
      expect(await outcomeOf(third.turn)).toEqual({ kind: "stopped" });
      const next = await ask(box, "never mind, something else");
      expect(box.turns().at(-1)).toMatchObject({ turn: next.turn, text: "never mind, something else" });
      expect(phone.lines("brew-site").filter(([role]) => role === "bot")).toEqual([["bot", "Half of it"]]);
    });

    it("goes back too when the bot had not begun on anything, and leaves the session as new", async () => {
      const box = await project();
      const tab = "00000000-0000-4000-8000-0000000000aa";
      await phone.send({ t: "tab", op: "open", bot: "brew-site", tab });
      await box.leave(1000, "asleep");
      const write = (clientId: string, text: string) => phone.send({ t: "send", bot: "brew-site", tab, clientId, text, attachments: [] });
      const view = () => phone.events().filter((e) => e.kind === "tab" && e.tab.id === tab).at(-1);
      await write("w1", "build it");
      await write("w2", "in English");
      expect(view()).toMatchObject({ tab: { title: "build it", queued: true } });
      await phone.send({ t: "stop", bot: "brew-site", tab, clientId: "stop-1" });
      expect(phone.events().filter((e) => e.kind === "unsent").map((e) => e.message.text)).toEqual(["in English", "build it"]);
      expect(view()).toMatchObject({ tab: { title: "", queued: false } });
      const back = await project();
      expect(back.turns()).toEqual([]);
      await write("w3", "build it in English");
      expect(view()).toMatchObject({ tab: { title: "build it in English" } });
      expect(back.turns().map((t) => t.text)).toEqual(["build it in English"]);
    });

    it("is not taken again from a page that never heard it arrived, once it was stopped", async () => {
      const { box } = await running();
      const { turn } = await ask(box, "in English");
      await phone.send({ t: "stop", bot: "brew-site", tab: null, clientId: "stop-1" });
      await phone.send({ t: "send", bot: "brew-site", tab: null, clientId: turn.slice(2), text: "in English", attachments: [] });
      expect(phone.frames.filter((f) => f.t === "refused")).toEqual([{ t: "refused", clientId: turn.slice(2), reason: "You stopped this message before it was read." }]);
      expect(await rows("SELECT text FROM chat_messages WHERE role = 'owner'")).toEqual([{ text: "build it" }]);
    });

    it("stays where it is, stopped, for an older page, which could not take it back", async () => {
      const { box, first } = await running();
      const second = await ask(box, "in English");
      await phone.send({ t: "stop", bot: "brew-site" });
      await box.durable({ t: "finished", turn: first.turn, outcome: { kind: "stopped" }, reply: "Half of it", usage: null, at: now() });
      expect(box.turns()).toHaveLength(1);
      expect(await outcomeOf(second.turn)).toEqual({ kind: "stopped" });
      expect(phone.lines("brew-site").filter(([role]) => role === "owner")).toEqual([["owner", "build it"], ["owner", "in English"]]);
    });

    it("is read at once when the owner sends it now, and shown so until it is", async () => {
      const { box, first } = await running();
      const second = await ask(box, "in English");
      const third = await ask(box, "and shorter");
      await phone.send({ t: "send-now", bot: "brew-site", tab: null });
      expect(orders(box).at(-1)).toEqual({ t: "steer-now", session: first.session, target: first.turn, turns: [second.turn, third.turn] });
      expect(views(second.turn)).toEqual([["queued", false], ["queued", true]]);
      await box.durable({ t: "steered", ...second, target: first.turn, at: now() });
      await box.durable({ t: "steered", ...third, target: first.turn, at: now() });
      expect(views(third.turn).at(-1)![0]).toBe("finished");
      await box.durable({ t: "finished", turn: first.turn, outcome: { kind: "done" }, reply: "Done.", usage: null, at: now() });
      expect(await outcomeOf(first.turn)).toEqual({ kind: "done" });
      expect(box.turns()).toHaveLength(1);
    });

    it("goes on with the model and effort picked meanwhile, and a message still reaches it", async () => {
      const { box, first } = await running({ ...hello, caps: [...hello.caps, "choice"] });
      const choices = (to: Box) => to.received.flatMap((f) => (f.t === "choice" ? [[f.session, f.choice]] : []));
      await phone.send({ t: "model", bot: "brew-site", tab: null, model: "opus", effort: "high" } as never);
      const picked = { model: "opus", effort: "high" };
      expect(choices(box)).toEqual([[first.session, picked]]);
      const second = await ask(box, "in English");
      expect(box.received.find((f) => f.t === "steer")).toMatchObject({ turn: second.turn, target: first.turn, choice: picked });
      const back = await Box.connect("bot-brew", { ...hello, caps: [...hello.caps, "choice"] });
      expect(choices(back)).toEqual([[first.session, picked]]);
      await back.durable({ t: "steered", ...second, target: first.turn, at: now() });
      await back.durable({ t: "finished", turn: first.turn, outcome: { kind: "done" }, reply: "Done.", usage: null, at: now() });
      await phone.send({ t: "model", bot: "brew-site", tab: null, model: "opus", effort: "low" } as never);
      expect(choices(back)).toHaveLength(1);
    });

    it("is shown to wait for the end of a turn whose conversation moves to another agent, which hears of no model", async () => {
      const both = { caps: [...hello.caps, "choice"], harnesses: ["claude" as const, "codex" as const] };
      const { box, first } = await running(both as never);
      const reads = () => phone.events().flatMap((e) => (e.kind === "turn" && e.turn.id === first.turn ? [e.turn.readsNothing ?? false] : [])).at(-1);
      expect(reads()).toBe(false);
      await phone.send({ t: "model", bot: "brew-site", tab: null, model: "gpt-6.3-astra", effort: null, harness: "codex" } as never);
      expect(reads()).toBe(true);
      await phone.send({ t: "model", bot: "brew-site", tab: null, model: "gpt-6.3-astra", effort: "low", harness: "codex" } as never);
      expect(box.received.filter((f) => f.t === "choice" || f.t === "steer")).toEqual([]);
    });

    it.each([["steer-now", hello], ["stop", { ...hello, caps: ["config", "steer"] }], ["stop", { ...hello, caps: ["config"] }]] as const)("ends a turn that cannot read it, by a $0, and runs next without being cut itself", async (order, caps) => {
      const { box, first } = await running(caps as typeof hello);
      const second = await ask(box, "in English");
      const third = await ask(box, "and shorter");
      await phone.send({ t: "send-now", bot: "brew-site", tab: null });
      expect(orders(box).at(-1)).toMatchObject({ t: order, session: first.session });
      await box.durable({ t: "finished", turn: first.turn, outcome: { kind: "stopped" }, reply: "", usage: null, at: now() });
      expect(await outcomeOf(first.turn)).toEqual({ kind: "stopped", by: "message" });
      await box.durable({ t: "started", ...second, at: now() });
      expect(orders(box).map((f) => f.t)).toEqual(["turn", order, "turn"]);
      expect(views(third.turn).at(-1)).toEqual(["queued", false]);
      await phone.send({ t: "send-now", bot: "brew-site", tab: null });
      expect(orders(box).map((f) => f.t)).toEqual(["turn", order, "turn", order]);
    });

    it("waits for the turn to start, or the box to come back, to be read now", async () => {
      const box = await Box.connect("bot-brew", hello);
      phone = await device();
      const first = await ask(box, "build it");
      const second = await ask(box, "in English");
      await phone.send({ t: "send-now", bot: "brew-site", tab: null });
      expect(orders(box).map((f) => f.t)).toEqual(["turn"]);
      await box.durable({ t: "started", ...first, at: now() });
      const now1 = { t: "steer-now", session: first.session, target: first.turn, turns: [second.turn] };
      expect(orders(box).slice(1)).toEqual([now1]);
      const back = await Box.connect("bot-brew", hello);
      expect(offers(back)).toEqual([[second.turn, first.turn]]);
      expect(orders(back)).toEqual([now1]);
    });

    it("is read in a turn that the harness started itself, which then does the owner's work, with their say", async () => {
      const { box, first } = await running();
      await box.durable({ t: "finished", turn: first.turn, outcome: { kind: "done" }, reply: "Building.", usage: null, at: now() });
      const second = await ask(box, "in English");
      const own = { turn: "own:1", session: first.session };
      await box.durable({ t: "started", ...own, at: now(), own: true });
      expect(offers(box)).toEqual([[second.turn, own.turn]]);
      const third = await ask(box, "and shorter");
      expect(offers(box).at(-1)).toEqual([third.turn, own.turn]);
      await box.durable({ t: "steered", ...second, target: own.turn, at: now() });
      expect(await rows("SELECT origin FROM turns WHERE id = ?", own.turn)).toEqual([{ origin: second.turn }]);
      await phone.send({ t: "stop", bot: "brew-site", tab: null, clientId: "stop-1" });
      await box.durable({ t: "finished", turn: own.turn, outcome: { kind: "stopped" }, reply: "", usage: null, at: now() });
      expect(phone.events().filter((e) => e.kind === "unsent").map((e) => e.message.text)).toEqual(["and shorter"]);
      expect(box.turns()).toHaveLength(2);
    });

    it("does not reach a run whose reply goes to others, and ends that run only when sent now", async () => {
      const { box, first } = await running();
      await box.durable({ t: "finished", turn: first.turn, outcome: { kind: "done" }, reply: "Built.", usage: null, at: now() });
      await runInDurableObject(desk(env), (_, state) => {
        state.storage.sql.exec("INSERT INTO turns (id, session, project, text, state, queued_at, steps, origin) VALUES ('connected:1', ?, 'brew-site', 'go on', 'accepted', ?, '[]', 'e:mail:1')", first.session, now());
      });
      const run = { turn: "connected:1", session: first.session };
      await box.durable({ t: "started", ...run, at: now() });
      await ask(box, "in English");
      expect(offers(box)).toEqual([]);
      await phone.send({ t: "send-now", bot: "brew-site", tab: null });
      expect(orders(box).at(-1)).toMatchObject({ t: "steer-now", target: run.turn });
    });

    it("leaves what others wait for in the queue at a Stop: a merge the session waits on still reaches it", async () => {
      const { box, first } = await running();
      await runInDurableObject(desk(env), (_, state) => {
        state.storage.sql.exec("INSERT INTO turns (id, session, project, text, state, queued_at, steps) VALUES ('landed:1', ?, 'brew-site', '[bot] Merged.', 'queued', ?, '[]')", first.session, now());
      });
      await phone.send({ t: "stop", bot: "brew-site", tab: null, clientId: "stop-1" });
      await box.durable({ t: "finished", turn: first.turn, outcome: { kind: "stopped" }, reply: "", usage: null, at: now() });
      expect(box.turns().at(-1)).toMatchObject({ turn: "landed:1" });
    });
  });

  it("frames resent after a reconnect are acked again and change nothing", async () => {
    const box = await project();
    const t = await ask(box, "hi");
    await box.send({ t: "accepted", seq: 1, turn: t.turn });
    await box.send({ t: "started", seq: 2, turn: t.turn, session: t.session, at: now() });
    await box.send({ t: "accepted", seq: 1, turn: t.turn });
    await box.send({ t: "started", seq: 2, turn: t.turn, session: t.session, at: now() });
    await tick(5000);
    expect(box.acks()).toEqual([1, 2, 1, 2]);
    expect(await rows("SELECT state FROM turns")).toEqual([{ state: "started" }]);
    expect(phone.events().filter((e) => e.kind === "turn").map((e) => e.turn.state)).toEqual(["queued", "sent", "accepted", "started"]);
  });

  it("a turn still sent when the link dropped goes again on the next hello, and nothing else does", async () => {
    const box = await project();
    const t = await ask(box, "hi");
    await box.leave(1000, "gone");
    await tick(0);
    const next = await Box.connect();
    expect(next.turns()).toEqual([{ t: "turn", turn: t.turn, session: { id: t.session, fresh: true }, text: "hi" , choice: { model: null, effort: null } }]);
    await next.durable({ t: "accepted", turn: t.turn });
    const third = await Box.connect();
    expect(third.turns()).toEqual([]);
  });

  it("names its open turns in the welcome, and ends the ones a new machine says it never took, so the tab goes on", async () => {
    const box = await project();
    const a = await ask(box, "one");
    const b = await ask(box, "two");
    await box.durable({ t: "accepted", turn: a.turn });
    await box.leave(1000, "gone");
    await tick(0);
    const fresh = await Box.connect();
    expect(fresh.received.find((f) => f.t === "welcome")).toEqual({ t: "welcome", caps: ["pool", "resumed"], limitedUntil: null, open: [a.turn] });
    expect(fresh.turns()).toEqual([]);
    await fresh.send({ t: "forgotten", turns: [a.turn, "c:unknown"] });
    expect(await rows("SELECT id, state, outcome FROM turns ORDER BY queued_at")).toEqual([
      { id: a.turn, state: "finished", outcome: JSON.stringify({ kind: "interrupted", lost: true }) },
      { id: b.turn, state: "sent", outcome: null },
    ]);
    expect(fresh.turns().map((t) => t.turn)).toEqual([b.turn]);
    await fresh.send({ t: "forgotten", turns: [a.turn] });
    expect(phone.lines("brew-site").filter(([role]) => role === "bot")).toHaveLength(1);
    expect(fresh.turns().map((t) => t.turn)).toEqual([b.turn]);
  });

  it("a box that still holds its open turns names none forgotten, and a turn it finished offline arrives as before", async () => {
    const box = await project();
    const t = await ask(box, "hi");
    await box.durable({ t: "accepted", turn: t.turn });
    await box.leave(1000, "gone");
    await tick(0);
    const back = await Box.connect();
    await back.send({ t: "finished", seq: 9, turn: t.turn, outcome: { kind: "done" }, reply: "done offline", usage: null, at: now() });
    expect(await rows("SELECT state, reply FROM turns")).toEqual([{ state: "finished", reply: "done offline" }]);
    const again = await Box.connect();
    expect(again.received.find((f) => f.t === "welcome")).toEqual({ t: "welcome", caps: ["pool", "resumed"], limitedUntil: null });
  });

  it("a limited turn replayed after its limit reset pauses nothing", async () => {
    const box = await project();
    const t = await ask(box, "one");
    const finishedAt = now();
    await box.durable({ t: "accepted", turn: t.turn });
    setNow(finishedAt + 2 * HOUR);
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "limited", until: finishedAt + HOUR }, reply: "", usage: null, at: finishedAt });
    const next = await ask(box, "two");
    expect(box.turns().map((t) => t.turn)).toContain(next.turn);
  });

  it("a turn left sent by a dropped link while another session hit the usage limit goes again when the limit ends", async () => {
    const box = await project();
    const a = await ask(box, "one");
    const b = await ask(box, "two", await newSession());
    const until = T0 + 2 * HOUR;
    await box.durable({ t: "accepted", turn: b.turn });
    await box.durable({ t: "finished", turn: b.turn, outcome: { kind: "limited", until }, reply: "", usage: null, at: now() });
    await box.leave(1000, "gone");
    await tick(0);
    const next = await Box.connect();
    expect(next.received[0]).toEqual({ t: "welcome", caps: ["pool", "resumed"], limitedUntil: until });
    expect(next.turns()).toEqual([]);
    expect(await rows("SELECT id, state FROM turns ORDER BY queued_at, rowid")).toEqual([
      { id: a.turn, state: "sent" },
      { id: b.turn, state: "finished" },
    ]);
    await tick(until - now());
    expect(next.turns()).toEqual([{ t: "turn", turn: a.turn, session: { id: a.session, fresh: true }, text: "one" , choice: { model: null, effort: null } }]);
  });

  it("the usage limit: the next messages wait, the chat is told once, and they run when it lifts", async () => {
    const box = await project();
    const t = await ask(box, "one");
    const until = T0 + 2 * HOUR;
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "limited", until }, reply: "", usage: null, at: now() });
    await ask(box, "two");
    await ask(box, "three", await newSession());
    expect(box.turns()).toHaveLength(1);
    expect(notes()).toEqual(["The usage limit lasts until Dec 7 11:00, and the work goes on then."]);
    await tick(until - now());
    expect(box.turns().map((x) => x.text)).toEqual(["one", "two", "three"]);
  });

  it("Stop asks the box to stop the running turn and any land fix it runs", async () => {
    const box = await project();
    await phone.send({ t: "stop", bot: "brew-site" });
    expect(box.received.filter((f) => f.t === "stop" || f.t === "land-stop")).toEqual([{ t: "land-stop" }]);
    const t = await ask(box, "long job");
    await box.durable({ t: "started", turn: t.turn, session: t.session, at: now() });
    await phone.send({ t: "stop", bot: "brew-site" });
    expect(box.received.filter((f) => f.t === "stop" || f.t === "land-stop")).toEqual([{ t: "land-stop" }, { t: "land-stop" }, { t: "stop", session: t.session }]);
  });

  it.each(["is down", "died before anyone knows"])("a Stop while the box's link %s shows at once, and reaches the box on its next hello", async (link) => {
    const box = await project();
    const t = await ask(box, "long job");
    await box.durable({ t: "started", turn: t.turn, session: t.session, at: now() });
    if (link === "is down") {
      await box.leave(1000, "gone");
      await tick(0);
    }
    await phone.send({ t: "stop", bot: "brew-site" });
    await phone.send({ t: "stop", bot: "brew-site" });
    const views = () => phone.events().flatMap((e) => (e.kind === "turn" ? [[e.turn.state, e.turn.stopping ?? false]] : []));
    expect(views().slice(2)).toEqual([["started", false], ["started", true]]);
    const back = await Box.connect();
    const stops = (b: Box) => b.received.filter((f) => f.t === "stop");
    expect(stops(back)).toEqual([{ t: "stop", session: t.session }]);
    await back.durable({ t: "finished", turn: t.turn, outcome: { kind: "stopped" }, reply: "", usage: null, at: now() });
    const next = await ask(back, "and now this");
    await back.durable({ t: "started", turn: next.turn, session: next.session, at: now() });
    expect(stops(await Box.connect())).toEqual([]);
  });

  it("a message sent into a dead link and then stopped never runs, and the next one does", async () => {
    const box = await project();
    const t = await ask(box, "wrong question");
    expect(box.turns().map(({ turn }) => turn)).toEqual([t.turn]);
    await phone.send({ t: "stop", bot: "brew-site" });
    const next = await ask(box, "right question");
    const back = await Box.connect();
    expect(back.received.filter((f) => f.t === "stop" || f.t === "turn")).toMatchObject([{ t: "stop", session: t.session }, { t: "turn", turn: next.turn, text: "right question" }]);
    expect(await rows("SELECT id, state, outcome FROM turns ORDER BY queued_at, rowid")).toEqual([
      { id: t.turn, state: "finished", outcome: JSON.stringify({ kind: "stopped" }) },
      { id: next.turn, state: "sent", outcome: null },
    ]);
  });

  it("a turn whose model cannot be reached or is busy is shown so on every device, until its box says otherwise", async () => {
    const box = await project();
    const t = await ask(box, "hi");
    await box.durable({ t: "started", turn: t.turn, session: t.session, at: now() });
    const seen = () => phone.events().flatMap((e) => (e.kind === "turn" && e.turn.state === "started" ? [e.turn.stalled ?? null] : []));
    await box.send({ t: "stalled", turns: {} });
    expect(seen()).toEqual([null]);
    await box.send({ t: "stalled", turns: { [t.turn]: "unreachable", "c:unknown": "busy" } });
    await box.send({ t: "stalled", turns: { [t.turn]: "unreachable" } });
    expect(seen()).toEqual([null, "unreachable"]);
    const laptop = await device();
    expect(laptop.frames.find((f) => f.t === "snapshot")!.turns).toMatchObject([{ id: t.turn, stalled: "unreachable" }]);
    await box.send({ t: "stalled", turns: { [t.turn]: "busy" } });
    await box.send({ t: "stalled", turns: {} });
    expect(seen()).toEqual([null, "unreachable", "busy", null]);
    const other = await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app" });
    await other.send({ t: "stalled", turns: { [t.turn]: "busy" } });
    expect(seen()).toHaveLength(4);
  });
});

describe("waking a Sprite", () => {
  it("does not leave messages thinking on a failed settings sync or count unsent messages as consumed", async () => {
    const box = await Box.connect("bot-brew", { caps: ["config", "warm"] });
    phone = await device();
    await rows("UPDATE projects SET rev = 2 WHERE name = 'brew-site'");
    const first = await ask(box, "first");
    const second = await ask(box, "second");
    await box.send({ t: "synced", rev: 1, ok: false, detail: "stale" });
    expect(await rows("SELECT state FROM turns WHERE id = ?", first.turn)).toEqual([{ state: "queued" }]);
    await box.send({ t: "synced", rev: 2, ok: false, detail: "Timed out" });
    for (const { turn } of [first, second]) {
      expect(await rows("SELECT state, json_extract(outcome, '$.kind') as kind FROM turns WHERE id = ?", turn)).toEqual([{ state: "finished", kind: "error" }]);
    }
    expect(await rows("SELECT session FROM harness_sessions WHERE session = ?", first.session)).toEqual([]);
    await box.send({ t: "synced", rev: 2, ok: true, detail: null });
    expect(box.turns()).toHaveLength(0);
    await ask(box, "try again");
    expect(box.turns().map(t => t.session)).toEqual([{ id: first.session, fresh: true }]);
  });

  it("watches a silent box while messages are still waiting for the settings acknowledgement", async () => {
    const box = await Box.connect("bot-brew", { caps: ["config"] });
    phone = await device();
    await rows("UPDATE projects SET rev = 1 WHERE name = 'brew-site'");
    await ask(box, "hello");
    fallSilent();
    await tick(45_001);
    expect(box.closed).toEqual({ code: 4000, reason: "silent" });
    expect(await wakes()).toHaveLength(1);
  });

  it("wakes a sleeping box while its new socket still owes a hello, then waits for sync and sends once", async () => {
    const first = await project();
    await first.leave(1000, "asleep");
    await rows("UPDATE projects SET rev = 1 WHERE name = 'brew-site'");
    const connecting = await Box.connect("bot-brew", null);
    const t = await ask(connecting, "hello");
    expect(notes()).toEqual([]);
    expect(connecting.received).toEqual([]);
    expect((await wakes()).map((w) => w.warm)).toEqual([{ id: t.session, fresh: true }]);
    await connecting.send({ t: "hello", v: 1, project: "brew-site", sprite: "brew-site", url: "https://http--brew-site--default--bot-979.sprites.app", hot: [], repos: [], caps: ["config", "warm"] });
    expect(connecting.received).toContainEqual({ t: "sync", rev: 1 });
    expect(connecting.turns()).toEqual([]);
    await connecting.send({ t: "synced", rev: 1, ok: true, detail: null });
    expect(connecting.turns().map((f) => f.turn)).toEqual([t.turn]);
  });

  it("sends the waiting turn on the hello of a box that says it runs the bot's settings, with no sync round trip", async () => {
    const first = await project();
    await first.leave(1000, "asleep");
    await rows("UPDATE projects SET rev = 7 WHERE name = 'brew-site'");
    const t = await ask(first, "hello");
    const back = await Box.connect("bot-brew", { caps: ["config", "warm"], rev: 7 });
    expect(back.turns().map((f) => f.turn)).toEqual([t.turn]);
    expect(back.received.filter((f) => f.t === "sync")).toEqual([]);
    expect(await rows("SELECT synced_rev, synced_detail FROM projects WHERE name = 'brew-site'")).toEqual([{ synced_rev: 7, synced_detail: null }]);
  });

  it("still syncs a box whose hello names other settings than the bot's, older or newer", async () => {
    const first = await project();
    await first.leave(1000, "asleep");
    await rows("UPDATE projects SET rev = 7 WHERE name = 'brew-site'");
    const t = await ask(first, "hello");
    for (const rev of [6, 8]) {
      const back = await Box.connect("bot-brew", { caps: ["config", "warm"], rev });
      expect(back.received).toContainEqual({ t: "sync", rev: 7 });
      expect(back.turns()).toEqual([]);
      if (rev === 6) await back.leave(1000, "asleep");
      else {
        await back.send({ t: "synced", rev: 7, ok: true, detail: null });
        expect(back.turns().map((f) => f.turn)).toEqual([t.turn]);
      }
    }
  });

  it("streams text and steps without rewriting the watchdog, which still detects a silent box", async () => {
    const box = await project();
    const t = await ask(box, "hello");
    await box.durable({ t: "started", turn: t.turn, session: t.session, at: now() });
    fallSilent();
    const alarms = await runInDurableObject(desk(env), (_, state) => vi.spyOn(state.storage, "setAlarm"));
    await box.send({ t: "delta", turn: t.turn, text: "Hi" });
    await box.send({ t: "progress", turn: t.turn, steps: [{ kind: "text", text: "Hi" }] });
    expect(phone.frames.some((f) => f.t === "delta" && f.text === "Hi")).toBe(true);
    expect(phone.frames.some((f) => f.t === "step")).toBe(true);
    expect(alarms).not.toHaveBeenCalled();
    await tick(45_001);
    expect(box.closed?.code).toBe(4000);
  });

  it("drops a link silent past 45 s, as a Sprite suspended mid-turn leaves it, and rings for the turn its box held", async () => {
    const box = await project();
    const t = await ask(box, "hi");
    await box.durable({ t: "accepted", turn: t.turn });
    fallSilent();
    await tick(44_999);
    expect(box.closed).toBeNull();
    expect(await wakes()).toEqual([]);
    await tick(1);
    expect(box.closed).toEqual({ code: 4000, reason: "silent" });
    expect(phone.events().filter((e) => e.kind === "bot").at(-1)!.bot).toMatchObject({ id: "brew-site", online: false });
    expect((await wakes()).map((r) => r.warm)).toEqual([null]);
    const back = await Box.connect();
    await back.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "hello", usage: null, at: now() });
    expect(phone.lines("brew-site").at(-1)).toEqual(["bot", "hello"]);
    await tick(15_000);
    expect(await wakes()).toHaveLength(1);
  });

  it("sends a message past a silent link to the doorbell instead, and a box that keeps pinging keeps its turn", async () => {
    const box = await project();
    const a = await ask(box, "one");
    await tick(10 * MIN);
    expect(box.closed).toBeNull();
    await box.durable({ t: "finished", turn: a.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
    fallSilent();
    await tick(45_000);
    const b = await ask(box, "two");
    expect(box.turns().map((t) => t.turn)).toEqual([a.turn]);
    expect((await wakes()).map(({ warm }) => ({ warm }))).toEqual([{ warm: { id: b.session, fresh: false } }]);
  });

  it("reading a chat neither wakes a sleeping bot nor warms a process", async () => {
    const box = await Box.connect("bot-brew", { caps: ["config", "warm"] });
    phone = await device();
    await phone.send({ t: "focus", bot: "brew-site" });
    expect(box.received.some((f) => f.t === "warm")).toBe(false);
    await box.leave(1000, "leaving");
    await tick(1000);
    await phone.send({ t: "focus", bot: "brew-site" });
    expect(await wakes()).toEqual([]);
  });

  it("warms the first session over a capable link when composing without starting a turn", async () => {
    const box = await Box.connect("bot-brew", { caps: ["config", "warm"] });
    phone = await device();
    await phone.send({ t: "focus", bot: "brew-site", composing: true });
    const hint = box.received.find((f) => f.t === "warm");
    expect(hint).toMatchObject({ session: { fresh: true } });
    expect(box.turns()).toEqual([]);
    expect(await wakes()).toEqual([]);
    expect((await ask(box, "hello")).session).toEqual(hint!.session.id);
  });

  it("warms a still focused tab once when configuration catches up, even with two devices", async () => {
    const box = await Box.connect("bot-brew", { caps: ["config", "warm"] });
    await rows("UPDATE projects SET rev = 1 WHERE name = 'brew-site'");
    phone = await device();
    const other = await device();
    for (const client of [phone, other]) await client.send({ t: "focus", bot: "brew-site", composing: true });
    const hints = () => box.received.filter((f) => f.t === "warm");
    await box.send({ t: "synced", rev: 1, ok: false, detail: "retry" });
    expect(hints()).toEqual([]);
    await box.send({ t: "synced", rev: 1, ok: true, detail: null });
    await box.send({ t: "synced", rev: 1, ok: true, detail: null });
    expect(hints()).toHaveLength(1);
    expect(box.turns()).toEqual([]);
    expect((await ask(box, "hello")).session).toEqual(hints()[0]!.session.id);
  });

  it("does not prewarm a tab left or sent to while config was catching up", async () => {
    const box = await Box.connect("bot-brew", { caps: ["config", "warm"] });
    phone = await device();
    for (const rev of [1, 2]) {
      await rows("UPDATE projects SET rev = " + rev + " WHERE name = 'brew-site'");
      await phone.send({ t: "focus", bot: "brew-site", composing: true });
      if (rev === 1) await phone.send({ t: "focus", bot: null });
      else await ask(box, "hello");
      await box.send({ t: "synced", rev, ok: true, detail: null });
    }
    expect(box.turns()).toHaveLength(1);
    const standby = box.turns()[0]!.session.id;
    expect(box.received.flatMap((f) => (f.t === "warm" ? [f.session.id] : []))).toEqual([standby]);
  });

  describe("the process that stands by for the next new conversation", () => {
    const hints = (box: Box) => box.received.flatMap((f) => (f.t === "warm" ? [f.session] : []));
    const finish = (box: Box, turn: string) => box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
    const askIn = async (box: Box, tab: string, text: string) => {
      const clientId = `n${++sent}`;
      await phone.send({ t: "send", bot: "brew-site", tab, clientId, text });
      return box.turns().find((f) => f.turn === `c:${clientId}`)!;
    };
    const openTab = async () => {
      const tab = crypto.randomUUID();
      await phone.send({ t: "tab", op: "open", bot: "brew-site", tab });
      return tab;
    };
    let box: Box;

    beforeEach(async () => {
      box = await Box.connect("bot-brew", { caps: ["config", "warm"] });
      phone = await device();
    });

    it("starts once a reply is done, takes that conversation's first turn, and is followed by another", async () => {
      const first = await ask(box, "hi");
      const early = hints(box).length;
      await finish(box, first.turn);
      const [standby, ...more] = hints(box).slice(early);
      expect(more).toEqual([]);
      expect(standby).toEqual({ id: expect.any(String), fresh: true });
      expect(standby!.id).not.toBe(first.session);

      const again = await ask(box, "more");
      expect(again.session).toBe(first.session);
      await finish(box, again.turn);
      expect(hints(box).at(-1)).toEqual(standby);

      const next = await askIn(box, await openTab(), "something else");
      expect(next.session).toEqual(standby);
      await finish(box, next.turn);
      expect(hints(box).at(-1)!.id).not.toBe(standby!.id);
    });

    it("follows the conversation last spoken in, on a box that started anew", async () => {
      const [one, other] = [await openTab(), await openTab()];
      for (const tab of [one, other, one]) {
        setNow(now() + 1_000);
        await finish(box, (await askIn(box, tab, "hi")).turn);
      }
      const spoken = box.turns().at(-1)!.session.id;
      const standby = hints(box).at(-1)!;
      await rows("UPDATE projects SET rev = 1");
      const anew = await Box.connect("bot-brew", { caps: ["config", "warm"], rev: 1 });
      expect(hints(anew)).toEqual([{ id: spoken, fresh: false }, standby]);
      const kept = await Box.connect("bot-brew", { caps: ["config", "warm"], rev: 1, hot: [spoken] });
      expect(hints(kept)).toEqual([standby]);
    });

    it("waits while another conversation still runs", async () => {
      const first = await ask(box, "hi");
      const other = await askIn(box, await openTab(), "hi");
      const before = hints(box).length;
      await finish(box, first.turn);
      expect(hints(box)).toHaveLength(before);
      await finish(box, other.turn);
      expect(hints(box)).toHaveLength(before + 1);
    });

    it("is not used on another agent than the one it runs", async () => {
      await rows("UPDATE projects SET box_harnesses = '[\"claude\",\"codex\"]'");
      await finish(box, (await ask(box, "hi")).turn);
      const standby = hints(box).at(-1)!;
      await phone.send({ t: "harness", bot: "brew-site", harness: "codex" });
      const next = await askIn(box, await openTab(), "hi");
      expect(next.session).toMatchObject({ harness: "codex", fresh: true });
      expect(next.session.id).not.toBe(standby.id);
      await finish(box, next.turn);
      expect(hints(box).at(-1)).toMatchObject({ harness: "codex", fresh: true });
    });
  });

  it("sends the first session with the wake and reuses it for the first message", async () => {
    const box = await project();
    await box.leave(1000, "asleep");
    await tick(1000);
    await phone.send({ t: "focus", bot: "brew-site", composing: true });
    await phone.send({ t: "focus", bot: "brew-site", composing: true });
    const warm = (await wakes())[0]!.warm;
    expect(warm).toEqual({ id: expect.any(String), fresh: true });
    expect(await rows("SELECT id FROM turns")).toEqual([]);
    expect((await ask(box, "hello")).session).toBe(warm.id);
    expect(await wakes()).toHaveLength(1);
    const back = await Box.connect();
    expect(back.turns()[0]?.session).toEqual(warm);
  });

  it("composing a message wakes its Sprite and warms its session, at most every 15 s, and not while linked", async () => {
    const box = await project();
    const t = await ask(box, "hi");
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
    await phone.send({ t: "focus", bot: "brew-site", composing: true });
    expect(await wakes()).toEqual([]);
    await box.leave(1000, "leaving");
    await tick(1000);
    await phone.send({ t: "focus", bot: "brew-site", composing: true });
    await phone.send({ t: "focus", bot: null });
    await tick(14_999);
    await phone.send({ t: "focus", bot: "brew-site", composing: true });
    expect(await wakes()).toHaveLength(1);
    await tick(1);
    await phone.send({ t: "focus", bot: "brew-site", composing: true });
    expect((await wakes()).map((r) => r.warm)).toEqual([
      { id: t.session, fresh: false },
      { id: t.session, fresh: false },
    ]);
    await tick(3000);
    const next = await ask(box, "again");
    expect(await wakes()).toHaveLength(2);
    expect(notes()).toEqual([]);
    const back = await Box.connect();
    expect(back.turns()).toEqual([{ t: "turn", turn: next.turn, session: { id: t.session, fresh: false }, text: "again" , choice: { model: null, effort: null } }]);
  });

  it("rings the doorbell with the session to warm, retries every 15 s three times, then says so once", async () => {
    const box = await project();
    await box.leave(1000, "leaving");
    await tick(1000);
    const t = await ask(box, "hi");
    expect(await wakes()).toEqual([{ origin: "https://http--brew-site--default--bot-979.sprites.app", warm: { id: t.session, fresh: true } }]);
    await tick(14_999);
    expect(await wakes()).toHaveLength(1);
    await tick(1);
    expect(await wakes()).toHaveLength(2);
    await tick(15_000);
    expect(await wakes()).toHaveLength(3);
    await tick(15_000);
    await tick(15_000);
    expect(await wakes()).toHaveLength(3);
    expect(notes()).toEqual(["Could not reach brew-site. Your message is safe and goes out as soon as it answers."]);
    const back = await Box.connect();
    expect(back.turns()).toEqual([{ t: "turn", turn: t.turn, session: { id: t.session, fresh: true }, text: "hi" , choice: { model: null, effort: null } }]);
  });

  it("rings no doorbell once nothing waits: the Sprite's own idle policy suspends it", async () => {
    const box = await project();
    const t = await ask(box, "hi");
    await tick(6 * MIN);
    expect(await wakes()).toEqual([]);
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
    await box.send({ t: "leaving" });
    await box.leave(1000, "leaving");
    for (let i = 0; i < 17; i++) await tick(4 * MIN);
    expect(await wakes()).toEqual([]);
  });
});

describe("recovering the owner's work", () => {
  const bot = "brew-site";
  const memory = { kind: "error", reason: "memory", message: "Memory ran low." };
  const retry = (turn: string) => phone.send({ t: "retry", bot, turn });
  const finish = (box: Box, turn: string, outcome: unknown, reply = "") =>
    box.durable({ t: "finished", turn, outcome, reply, usage: null, at: now() });

  async function working() {
    const box = await project();
    const { turn, session } = await ask(box, "finish the video");
    await box.durable({ t: "started", turn, session, at: now() });
    return { box, turn, session };
  }

  async function disconnected() {
    const work = await working();
    await work.box.leave(1001, "link lost");
    await gateway().usePool({ wake: { kind: "waking", generation: 2 } });
    for (let i = 0; i < 5; i++) await tick(15_000);
    expect(phone.events().some(e => e.kind === "bot" && e.bot.unreachable)).toBe(true);
    return work;
  }

  it("keeps Try again through a lost link and continues once if the Box restarted", async () => {
    const { turn, session } = await disconnected();
    const before = (await wakes()).length;
    await retry(turn);
    await retry(turn);
    expect(await wakes()).toHaveLength(before + 1);
    const other = await device();
    expect(other.frames[0]!.turns).toMatchObject([{ id: turn, retrying: true }]);
    expect(other.frames[0]!.messages).toContainEqual(expect.objectContaining({ role: "note", connectionNotice: true }));
    const back = await Box.connect("bot-brew", { resumed: true });
    expect(back.turns()).toEqual([]);
    await finish(back, turn, { kind: "interrupted" });
    await finish(back, turn, { kind: "interrupted" });
    await other.send({ t: "retry", bot, turn });
    expect(back.turns()).toHaveLength(1);
    const [resume] = back.turns();
    expect(resume!.session).toMatchObject({ id: session, fresh: false });
    expect(resume!.text).toMatch(/already done/i);
    await finish(back, resume!.turn, { kind: "done" }, "ready");
    expect(phone.lines(bot).filter(([who, text]) => who === "owner" || text === "ready")).toEqual([["owner", "finish the video"], ["bot", "ready"]]);
    expect((await inbox()).items.some(item => item.kind === "error")).toBe(false);
  });

  it("automatically continues an ordinary chat once with less memory, then waits for a deliberate retry", async () => {
    const { box, session, turn } = await working();
    await finish(box, turn, memory);
    expect(box.turns()).toHaveLength(2);
    const next = box.turns()[1]!;
    expect(next.session).toEqual({ id: session, fresh: false });
    expect(next.text).toMatch(/still running.*one worker.*video/i);
    expect(next.unattended).toBeUndefined();
    expect((await inbox()).items.some(item => item.kind === "error")).toBe(false);
    await finish(box, next.turn, memory);
    expect(box.turns()).toHaveLength(2);
    expect((await inbox()).items.filter(item => item.kind === "error")).toHaveLength(1);
    await retry(turn);
    expect(box.turns()).toHaveLength(2);
    await retry(next.turn);
    await retry(next.turn);
    expect(box.turns()).toHaveLength(3);
    expect(box.turns()[2]!.session.id).toBe(session);
    expect((await inbox()).items.some(item => item.kind === "error")).toBe(false);
    await finish(box, box.turns()[2]!.turn, memory);
    expect(box.turns()).toHaveLength(3);
  });

  it("leaves a surviving run alone when the link returns and its answer wins", async () => {
    const { turn } = await disconnected();
    await retry(turn);
    const back = await Box.connect("bot-brew", { resumed: true });
    await finish(back, turn, { kind: "done" }, "ready");
    await retry(turn);
    expect(back.turns()).toEqual([]);
    expect(phone.lines(bot).filter(([role]) => role === "bot")).toEqual([["bot", "ready"]]);
  });

  it("consumes the retry when the same session is still running, even if it crashes later", async () => {
    const { turn, session } = await disconnected();
    await retry(turn);
    const back = await Box.connect("bot-brew", { resumed: true, hot: [session] });
    expect((await device()).frames[0]!.turns[0].retrying).toBeUndefined();
    await finish(back, turn, { kind: "interrupted" });
    expect(back.turns()).toEqual([]);
    await retry(turn);
    expect(back.turns()).toHaveLength(1);
  });

  it("delivers a queued message under its original id without authorizing a second run", async () => {
    const box = await project();
    await box.leave(1001, "link lost");
    const { turn } = await ask(box, "finish the video");
    await retry(turn);
    await retry(turn);
    const back = await Box.connect();
    expect(back.turns().map(t => t.turn)).toEqual([turn]);
    await finish(back, turn, { kind: "interrupted" });
    expect(back.turns()).toHaveLength(1);
  });

  it("waits for the owner's answer instead of bypassing an open question", async () => {
    const { box, turn } = await working();
    await box.durable({ t: "ask", turn, question: "Which version?", options: ["A", "B"], multi: false });
    await finish(box, turn, memory);
    await retry(turn);
    expect(box.turns()).toHaveLength(1);
  });

  it("honors Stop even after a retry request and never retries a later interruption for that request", async () => {
    const { turn } = await disconnected();
    await retry(turn);
    await phone.send({ t: "stop", bot });
    const back = await Box.connect("bot-brew", { resumed: true });
    await finish(back, turn, { kind: "interrupted" });
    await retry(turn);
    expect(back.turns()).toEqual([]);
    const next = await ask(back, "new request");
    await finish(back, next.turn, { kind: "interrupted" });
    expect(back.turns()).toHaveLength(1);
  });

  it("keeps the newer message ahead of any recovery, even on a late or repeated click", async () => {
    const { box, turn } = await working();
    const other = await ask(box, "do this instead");
    await finish(box, turn, memory);
    await retry(turn);
    await finish(box, other.turn, { kind: "done" });
    await retry(turn);
    expect(box.turns().map(f => f.turn)).toEqual([turn, other.turn]);
  });

  it("recovers an interrupted turn only by request, including after a fresh snapshot", async () => {
    const { box, turn } = await working();
    await finish(box, turn, { kind: "interrupted", lost: true });
    expect(box.turns()).toHaveLength(1);
    const device2 = await device();
    expect(device2.frames[0]!.messages).toContainEqual(expect.objectContaining({ turn, outcome: { kind: "interrupted", lost: true, recovery: "available" } }));
    await device2.send({ t: "retry", bot: "another", turn });
    expect(box.turns()).toHaveLength(1);
    await device2.send({ t: "retry", bot, turn });
    expect(box.turns()).toHaveLength(2);
    await finish(box, box.turns()[1]!.turn, { kind: "error", message: "Check login" });
    await retry(box.turns()[1]!.turn);
    expect(box.turns()).toHaveLength(2);
  });
});

describe("going on after the owner's Stop", () => {
  const bot = "brew-site";
  const STOPPED = { kind: "stopped" };
  const stop = () => phone.send({ t: "stop", bot, tab: null, clientId: "stop-1" });
  const goOn = (turn: string) => phone.send({ t: "retry", bot, turn });
  const finish = (box: Box, turn: string, outcome: unknown = STOPPED, reply = "") =>
    box.durable({ t: "finished", turn, outcome, reply, usage: null, at: now() });
  const ending = async (turn: string) => (await device()).frames[0]!.messages.findLast((m: { turn: string; role: string }) => m.turn === turn && m.role === "bot")?.outcome;

  async function working(box?: Box) {
    box ??= await project();
    const { turn, session } = await ask(box, "finish the video");
    await box.durable({ t: "started", turn, session, at: now() });
    return { box, turn, session };
  }

  it("waits until the owner asks, then goes on once in the same conversation", async () => {
    const { box, turn, session } = await working();
    await stop();
    await finish(box, turn, STOPPED, "Half of it");
    expect(box.turns()).toHaveLength(1);
    expect(await ending(turn)).toEqual({ kind: "stopped", recovery: "available" });
    await phone.send({ t: "retry", bot: "another", turn });
    expect(box.turns()).toHaveLength(1);
    await goOn(turn);
    await goOn(turn);
    expect(box.turns()).toHaveLength(2);
    const next = box.turns()[1]!;
    expect(next.session).toMatchObject({ id: session, fresh: false });
    expect(next.text).toMatch(/owner stopped your last turn.*go on.*already done/i);
    await finish(box, next.turn, { kind: "done" }, "ready");
    await goOn(turn);
    expect(box.turns()).toHaveLength(2);
    expect(phone.lines(bot)).toEqual([["owner", "finish the video"], ["bot", "Half of it"], ["bot", "ready"]]);
  });

  it("goes on as often as the owner stops and asks", async () => {
    const { box, turn, session } = await working();
    let last = turn;
    for (let times = 1; times <= 5; times++) {
      await stop();
      await finish(box, last);
      await goOn(last);
      expect(box.turns()).toHaveLength(times + 1);
      last = box.turns().at(-1)!.turn;
      await box.durable({ t: "started", turn: last, session, at: now() });
    }
    await finish(box, last, { kind: "error", reason: "memory", message: "Memory ran low." });
    expect(box.turns().at(-1)!.text).toMatch(/low memory/);
  });

  it("goes on although the Stop gave back what the bot had not read, and leaves that with the owner", async () => {
    const { box, turn } = await working();
    await ask(box, "in English");
    await stop();
    await finish(box, turn);
    expect(await ending(turn)).toEqual({ kind: "stopped", recovery: "available" });
    await goOn(turn);
    expect(box.turns()).toHaveLength(2);
    expect(box.turns()[1]!.text).not.toMatch(/English/);
  });

  it.each([["a Stop", STOPPED], ["an interruption", { kind: "interrupted" }]])("goes on after %s although the turn had read a later message", async (_, outcome) => {
    const box = await Box.connect("bot-brew", { caps: ["config", "steer"] });
    phone = await device();
    const { turn, session } = await working(box);
    const later = await ask(box, "in English");
    await box.durable({ t: "steered", turn: later.turn, target: turn, session, at: now() });
    if (outcome === STOPPED) await stop();
    await finish(box, turn, outcome);
    await goOn(turn);
    expect(box.turns()).toHaveLength(2);
  });

  it("never goes on by itself, whatever was asked before the Stop", async () => {
    const { box, turn } = await working();
    await box.leave(1001, "link lost");
    await gateway().usePool({ wake: { kind: "waking", generation: 2 } });
    for (let i = 0; i < 5; i++) await tick(15_000);
    await goOn(turn);
    await stop();
    const back = await Box.connect("bot-brew", { resumed: true });
    await finish(back, turn);
    expect(back.turns()).toEqual([]);
    await goOn(turn);
    expect(back.turns()).toHaveLength(1);
  });

  it("gives the bot the message itself, files and all, when it was stopped before the bot read it", async () => {
    const box = await project();
    const files = [{ key: `att/${bot}/0b7d2c1e-6a49-4c8e-9a51-3f0e8d6b2a10/notes.txt`, name: "notes.txt", mime: "text/plain", size: 12 }];
    await phone.send({ t: "send", bot, clientId: "first", text: "summarize this", attachments: files });
    const [first] = box.turns();
    await box.durable({ t: "accepted", turn: first!.turn });
    await stop();
    await finish(box, first!.turn);
    await goOn(first!.turn);
    expect(box.turns()).toHaveLength(2);
    expect(box.turns()[1]).toMatchObject({ text: "summarize this", attachments: first!.attachments });
  });

  it("goes on with work that the harness took up itself", async () => {
    const { box, turn, session } = await working();
    await finish(box, turn, { kind: "done" }, "Rendering.");
    await box.durable({ t: "started", turn: "own:1", session, at: now(), own: true });
    await stop();
    await finish(box, "own:1");
    expect(await ending("own:1")).toEqual({ kind: "stopped", recovery: "available" });
    await goOn("own:1");
    expect(box.turns()).toHaveLength(2);
  });

  it("lets a newer message win, and says nothing of going on when a message ended the turn", async () => {
    const box = await Box.connect("bot-brew", { caps: ["config", "steer"] });
    phone = await device();
    const { turn } = await working(box);
    const next = await ask(box, "do this instead");
    await phone.send({ t: "send-now", bot, tab: null });
    await finish(box, turn);
    expect(await ending(turn)).toEqual({ kind: "stopped", by: "message" });
    await goOn(turn);
    await finish(box, next.turn, { kind: "done" });
    await goOn(turn);
    expect(box.turns().map((t) => t.turn)).toEqual([turn, next.turn]);
  });

  it("waits for the owner's answer to an open question", async () => {
    const { box, turn } = await working();
    await box.durable({ t: "ask", turn, question: "Which version?", options: ["A", "B"], multi: false });
    await stop();
    await finish(box, turn);
    expect(await ending(turn)).toEqual({ kind: "stopped" });
    await goOn(turn);
    expect(box.turns()).toHaveLength(1);
  });
});

describe("a bot that cannot be reached", () => {
  const pool = () => env.GATEWAY as unknown as { usePool(answers: unknown): Promise<void> };
  const NO_ANSWER = { wake: { kind: "failed", message: "The bot's machine did not answer." } };
  const ANSWERED = { wake: { kind: "waking", generation: 2 } };
  const WAITS = "Could not reach brew-site. Your message is safe and goes out as soon as it answers.";
  const shown = () => phone.events().filter((e) => e.kind === "bot").map((e) => e.bot.unreachable ?? false);
  const admitted = () => runInDurableObject(desk(env), (instance: Desk) => instance.machineState("brew-site", { kind: "admitted", generation: 2 }));

  /** The seconds from now at which the bot is rung, over the next `seconds`. */
  async function rungFor(seconds: number): Promise<number[]> {
    const at: number[] = [];
    for (let s = 5; s <= seconds; s += 5) {
      const before = (await wakes()).length;
      await tick(5_000);
      for (let n = (await wakes()).length - before; n > 0; n--) at.push(s);
    }
    return at;
  }

  async function asleep(answers: unknown): Promise<Box> {
    const box = await project();
    await box.leave(1000, "leaving");
    await tick(1000);
    await pool().usePool(answers);
    return box;
  }

  it.each([["its machine gives no answer", NO_ANSWER], ["the pool gives none", { unavailable: true }]])("is rung for as long as a message waits while %s, and gets it without another", async (_why, answers) => {
    const box = await asleep(answers);
    const t = await ask(box, "hi");
    expect(await wakes()).toHaveLength(1);
    expect(await rungFor(300)).toEqual([15, 30, 45, 105, 165, 225, 285]);
    await pool().usePool(ANSWERED);
    expect(await rungFor(45)).toEqual([45]);
    const back = await Box.connect("bot-brew", { resumed: true });
    expect(back.turns()).toEqual([{ t: "turn", turn: t.turn, session: { id: t.session, fresh: true }, text: "hi", choice: { model: null, effort: null } }]);
    expect(await rungFor(120)).toEqual([]);
    expect(notes()).toEqual([WAITS]);
  });

  it("is rung again when the pool's own ring, as it lets the bot out of the line, gets lost", async () => {
    const box = await asleep(NO_ANSWER);
    await ask(box, "hi");
    expect(await rungFor(25)).toEqual([15]);
    await pool().usePool({ wake: { kind: "queued", ahead: 0, behind: "cell" } });
    expect(await rungFor(5)).toEqual([5]);
    await pool().usePool(NO_ANSWER);
    await tick(2_000);
    await admitted();
    expect(await rungFor(80)).toEqual([15, 75]);
  });

  it("gets every try of its own once its machine answers, however many rings nobody answered before", async () => {
    const box = await asleep(NO_ANSWER);
    await ask(box, "hi");
    await rungFor(110);
    await pool().usePool(ANSWERED);
    expect(await rungFor(600)).toEqual([55, 115, 175]);
    expect(notes()).toEqual([WAITS]);
  });

  it("says so once, where the owner waits and by the bot's name, and shows it on every device until the bot is back", async () => {
    const box = await asleep(NO_ANSWER);
    await phone.send({ t: "rename", bot: "brew-site", name: "Brew" });
    const [first, second] = [await newSession(), await newSession()];
    const t = await ask(box, "hi", first);
    await ask(box, "and this", second);
    await rungFor(40);
    expect(shown()).not.toContain(true);
    await rungFor(5);
    const said = phone.events().filter((e) => e.kind === "message" && e.message.role === "note").map((e) => [e.message.tab, e.message.text]);
    expect(said).toEqual([[first, "Could not reach Brew. Your message is safe and goes out as soon as it answers."]]);
    expect(shown().at(-1)).toBe(true);
    expect((await inbox()).items.map((item) => [item.tab, item.summary])).toEqual(said);
    const reloaded = await device();
    expect(reloaded.frames[0]!.bots[0]).toMatchObject({ name: "Brew", online: false, unreachable: true });

    await rungFor(300);
    expect(notes()).toHaveLength(1);
    await pool().usePool(ANSWERED);
    await rungFor(60);
    expect(shown().at(-1)).toBe(true);
    const back = await Box.connect("bot-brew", { resumed: true });
    expect(shown().at(-1)).toBe(false);
    expect((await inbox()).items).toEqual([]);
    await back.durable({ t: "started", turn: t.turn, session: t.session, at: now() });
    await back.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "hello", usage: null, at: now() });
    expect(phone.lines("brew-site").filter(([role]) => role === "bot")).toEqual([["bot", "hello"]]);
  });

  it("is rung at once when the owner tries again, for the same message and with no second word of it", async () => {
    const box = await asleep(ANSWERED);
    const t = await ask(box, "hi");
    expect(await rungFor(600)).toEqual([15, 30]);
    expect(shown().at(-1)).toBe(true);
    await phone.send({ t: "retry", bot: "brew-site" });
    expect(await wakes()).toHaveLength(4);
    expect((await wakes()).at(-1)!.warm).toEqual({ id: t.session, fresh: true });
    expect(await rungFor(600)).toEqual([15, 30]);
    expect(notes()).toEqual([WAITS]);
    expect(await rows("SELECT id FROM turns")).toEqual([{ id: t.turn }]);

    await phone.send({ t: "retry", bot: "brew-site" });
    const back = await Box.connect("bot-brew", { resumed: true });
    expect(back.turns().map((frame) => frame.turn)).toEqual([t.turn]);
    const rung = (await wakes()).length;
    await phone.send({ t: "retry", bot: "brew-site" });
    expect(await wakes()).toHaveLength(rung);
  });

  it("is tried as often as at first once the owner writes again, though they know already", async () => {
    const box = await asleep(NO_ANSWER);
    await ask(box, "hi");
    await rungFor(125);
    await ask(box, "still there?");
    expect(await wakes()).toHaveLength(6);
    expect(await rungFor(110)).toEqual([15, 30, 45, 105]);
    expect(notes()).toEqual([WAITS]);
  });

  it("is let be once the owner stops the message, and starts over with the next", async () => {
    const box = await asleep(NO_ANSWER);
    const tab = await newSession();
    const t = await ask(box, "hi", tab);
    await rungFor(60);
    await phone.send({ t: "stop", bot: "brew-site", tab });
    expect(await rows("SELECT id, state, outcome FROM turns")).toEqual([{ id: t.turn, state: "finished", outcome: '{"kind":"stopped"}' }]);
    expect(phone.events().filter((e) => e.kind === "message").at(-1)!.message).toMatchObject({ tab, role: "bot", turn: t.turn, outcome: { kind: "stopped" } });
    expect(shown().at(-1)).toBe(false);
    expect((await inbox()).items).toEqual([]);
    expect(await rungFor(300)).toEqual([]);

    await ask(box, "one more", tab);
    expect(await rungFor(40)).toEqual([15, 30]);
    expect(notes()).toEqual([WAITS]);
    await rungFor(5);
    expect(notes()).toEqual([WAITS, WAITS]);
  });

  it("stays linked when an earlier ring fails only after its box came", async () => {
    const box = await asleep({ ...NO_ANSWER, late: true });
    const asked = ask(box, "hi");
    await vi.waitFor(async () => expect(await wakes()).toHaveLength(1));
    const back = Box.connect("bot-brew", { resumed: true });
    await vi.waitFor(async () => expect(await rows("SELECT state FROM turns")).toEqual([{ state: "sent" }]));
    await pool().usePool(NO_ANSWER);
    await Promise.all([asked, back]);
    expect(await rows("SELECT fenced, rings, told FROM projects")).toEqual([{ fenced: 0, rings: 0, told: null }]);
  });

  it.each([["nothing else goes on", false], ["another bot works all the while", true]])("is rung 15 s after its link drops in the middle of a reply, when %s", async (_why, busy) => {
    const box = await project();
    const t = await ask(box, "hi");
    await box.durable({ t: "started", turn: t.turn, session: t.session, at: now() });
    const other = await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app" });
    await tick(5_000);
    await box.leave(1011, "gone");
    const at: number[] = [];
    for (let s = 5; s <= 120; s += 5) {
      at.push(...(await rungFor(5)).map(() => s));
      if (busy) await other.send({ t: "busy", why: s % 10 ? ["session"] : ["session", "land"] });
    }
    expect(at).toEqual([15, 30, 45]);
    expect(notes()).toEqual(["Could not reach brew-site. Its work goes on as soon as it answers."]);
    const back = await Box.connect();
    await back.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "hello", usage: null, at: now() });
    expect(phone.lines("brew-site").at(-1)).toEqual(["bot", "hello"]);
  });

  it("is not rung when its box is back by itself within 15 s of the drop", async () => {
    const box = await project();
    const t = await ask(box, "hi");
    await box.durable({ t: "started", turn: t.turn, session: t.session, at: now() });
    await box.leave(1011, "gone");
    await tick(10_000);
    await Box.connect();
    expect(await rungFor(60)).toEqual([]);
  });

  it("is said to be paused, and no longer unreachable, once its account has no time left", async () => {
    const box = await asleep(NO_ANSWER);
    await ask(box, "hi", await newSession());
    await rungFor(45);
    expect((await inbox()).items.map((item) => item.summary)).toEqual([WAITS]);
    await pool().usePool({ wake: { kind: "paused", reason: "plan_limit", message: "No time left this month." } });
    await rungFor(60);
    expect((await inbox()).items.map((item) => item.summary)).toEqual(["brew-site is paused. No time left this month."]);
    expect(phone.events().filter((e) => e.kind === "bot").at(-1)!.bot).toMatchObject({ paused: true });
    expect(shown().at(-1)).toBe(false);
  });

  it("is not rung for a message that waits for the usage limit to end", async () => {
    const box = await asleep(ANSWERED);
    await runInDurableObject(desk(env), (_, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('limited_until', ?)", String(now() + 10 * MIN));
    });
    await ask(box, "hi");
    expect(await rungFor(595)).toEqual([]);
    expect(notes()).toHaveLength(1);
    expect(await rungFor(5)).toEqual([5]);
  });
});

describe("approvals", () => {
  it("a card in the asking session's chat, once; the decision closes it and wakes the idle session", async () => {
    const box = await project();
    const t = await ask(box, "buy keywords");
    await box.durable({ t: "accepted", turn: t.turn });
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "Waiting for approval.", usage: null, at: now() });
    const notice = { kind: "ticket", ticket: "t_1", machine: "brew-site", session: t.session, operation: "dataforseo.keywords", priceUsd: 0.05, detail: "50 keywords", approveUrl: "https://gw/approve/t_1" } as const;
    await desk(env).notice(notice);
    await desk(env).notice(notice);
    const asked = async () => (await rows("SELECT bot, session, card FROM chat_messages WHERE role = 'card'")).map((r) => ({ ...r, card: JSON.parse(String(r.card)) }));
    const card = { id: "p:t_1", ability: "bucky", card: "approval", data: { title: "dataforseo.keywords · $0.05", detail: "50 keywords", machine: "brew-site", url: "https://gw/approve/t_1" } };
    expect(await asked()).toEqual([{ bot: "brew-site", session: t.session, card: { ...card, state: "open", outcome: null } }]);
    await desk(env).notice({ kind: "decided", id: "t_1", status: "approved", session: t.session });
    expect((await asked()).map((r) => r.card)).toEqual([{ ...card, state: "closed", outcome: "Approved" }]);
    expect(box.turns().at(-1)).toEqual({
      t: "turn",
      turn: "notice:t_1",
      session: { id: t.session, fresh: false },
      text: decisionPrompt({ kind: "decided", id: "t_1", status: "approved", session: t.session }),
      choice: { model: null, effort: null },
    });
  });

  it("an approval for a busy session wakes nothing, and one from a machine that is no bot's is said in no chat", async () => {
    const box = await project();
    const t = await ask(box, "work");
    await box.durable({ t: "accepted", turn: t.turn });
    await desk(env).notice({ kind: "grant", grant: "g_1", machine: "laptop", session: null, label: "SEO run", capUsd: 5, commands: 0, approveUrl: "https://gw/g_1" });
    await desk(env).notice({ kind: "decided", id: "g_1", status: "active", session: null });
    await desk(env).notice({ kind: "ticket", ticket: "t_2", machine: "brew-site", session: t.session, operation: "op", priceUsd: 1, detail: "", approveUrl: "https://gw/t_2" });
    await desk(env).notice({ kind: "decided", id: "t_2", status: "denied", session: t.session });
    expect((await rows("SELECT card FROM chat_messages WHERE role = 'card'")).map((r) => JSON.parse(String(r.card)))).toMatchObject([{ id: "p:t_2", state: "closed", outcome: "Denied" }]);
    expect(box.turns().map((x) => x.turn)).toEqual([t.turn]);
  });
});

describe("land work", () => {
  const lands = (box: Box) => box.received.filter((f) => f.t === "land").length;

  it("a hello's repositories are the bot's, and land work for one of them goes to its linked box at once, once it can land", async () => {
    const box = await project([SANDBOX, "cychien/brew"]);
    expect(await rows("SELECT repos, land_due FROM projects")).toEqual([{ repos: JSON.stringify([SANDBOX, "cychien/brew"]), land_due: null }]);
    await desk(env).landWork([SANDBOX]);
    expect(lands(box)).toBe(0);
    await withCoding();
    await desk(env).landWork(["cychien/other"]);
    expect(lands(box)).toBe(0);
    await desk(env).landWork(["Cychien/Land-Sandbox"]);
    await settle();
    expect(lands(box)).toBe(1);
    expect(await rows("SELECT land_due FROM projects")).toEqual([{ land_due: null }]);
    expect(await wakes()).toEqual([]);
  });

  it("land work for a Sprite that is not linked rings its doorbell, retries, and is sent on the box's hello", async () => {
    const box = await project([SANDBOX]);
    await withCoding();
    await box.leave(1000, "leaving");
    await tick(0);
    await desk(env).landWork([SANDBOX]);
    await settle();
    expect((await wakes()).map((r) => [r.origin, { warm: r.warm }])).toEqual([["https://http--brew-site--default--bot-979.sprites.app", { warm: null }]]);
    await desk(env).landWork([SANDBOX]);
    await settle();
    expect(await wakes()).toHaveLength(1);
    await tick(15_000);
    expect(await wakes()).toHaveLength(2);
    const back = await Box.connect("bot-brew", { repos: [SANDBOX] });
    expect(lands(back)).toBe(1);
    expect(await rows("SELECT land_due FROM projects")).toEqual([{ land_due: null }]);
    await tick(15_000);
    expect(await wakes()).toHaveLength(2);
  });

  it("while the usage limit holds, land work waits and goes when the limit lifts", async () => {
    const box = await project([SANDBOX]);
    await withCoding();
    await runInDurableObject(desk(env), (_, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('limited_until', ?)", String(now() + 10 * MIN));
    });
    await desk(env).landWork([SANDBOX]);
    await settle();
    expect(lands(box)).toBe(0);
    await tick(10 * MIN);
    expect(lands(box)).toBe(1);
  });

  it("a turn Claude Code started itself becomes a turn of the session it ran in, once however often its start comes, and its reply reaches the owner", async () => {
    const box = await project();
    const t = await ask(box, "start the build in the background");
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "Started it.", usage: null, at: now() });
    const own = "own:9f4b1c2e-0000-4000-8000-000000000001";
    const seq = await box.durable({ t: "started", turn: own, session: t.session, at: now(), own: true });
    await box.durable({ t: "started", turn: own, session: t.session, at: now(), own: true });
    await box.durable({ t: "finished", turn: own, outcome: { kind: "done" }, reply: "The build passed.", usage: null, at: now() });
    expect(box.acks()).toContain(seq);
    expect(await rows("SELECT session, state, reply FROM turns WHERE id = ?", own)).toEqual([{ session: t.session, state: "finished", reply: "The build passed." }]);
    expect(phone.lines("brew-site").at(-1)).toEqual(["bot", "The build passed."]);
    expect(box.turns().map((x) => x.turn)).not.toContain(own);
    const stranger = await box.durable({ t: "started", turn: "own:x", session: "nobody", at: now(), own: true });
    expect(box.acks()).toContain(stranger);
    expect(await rows("SELECT id FROM turns WHERE id = 'own:x'")).toEqual([]);
  });

  it("each land event is a note in the bot's chat, once however often its frame is sent, and is acked each time", async () => {
    const box = await Box.connect("bot-brew", { repos: [SANDBOX], caps: ["config"] });
    phone = await device();
    await withCoding();
    const event = { t: "landed", id: "e-1", pr: "cychien/land-sandbox#12", text: "cychien/land-sandbox#12: CI failed; an agent is fixing it <attempt 1 of 2>." };
    const first = await box.durable(event);
    const again = await box.durable(event);
    await tick(1000);
    expect(box.acks()).toEqual(expect.arrayContaining([first, again]));
    expect(notes()).toEqual(["cychien/land-sandbox#12: CI failed; an agent is fixing it <attempt 1 of 2>."]);
  });

  it("a merge a session landed is a note in its tab and one turn for it, queued behind a running turn; an unknown session gets the note alone", async () => {
    const box = await Box.connect("bot-brew", { repos: [SANDBOX], caps: ["config"] });
    phone = await device();
    await withCoding();
    const sync = box.received.find((f) => f.t === "sync")!;
    await box.send({ t: "synced", rev: sync.rev, ok: true, detail: null });
    const t = await ask(box, "land it");
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "Waiting on CI.", usage: null, at: now() });
    const text = `${SANDBOX}#12 merged: https://github.com/${SANDBOX}/pull/12. Carry on with what waited on it.`;
    const merged = { t: "landed", id: `merged:${SANDBOX}#12:${t.session}`, pr: `${SANDBOX}#12`, session: t.session, text };
    await box.durable(merged);
    await box.durable(merged);
    const resumed = { t: "turn", rev: sync.rev, turn: `landed:brew-site:${merged.id}`, session: { id: t.session, fresh: false }, text: `[bot] ${text}`, choice: { model: null, effort: null } };
    expect(box.turns().slice(1)).toEqual([resumed]);
    await box.durable({ ...merged, id: "merged:again" });
    await box.durable({ ...merged, id: "merged:nobody", session: "nobody" });
    expect(box.turns().slice(1)).toEqual([resumed]);
    await box.durable({ t: "finished", turn: resumed.turn, outcome: { kind: "done" }, reply: "On it.", usage: null, at: now() });
    expect(box.turns().slice(2)).toEqual([{ ...resumed, turn: "landed:brew-site:merged:again" }]);
    expect(notes()).toEqual([text, text, text]);
    expect((await desk(env).info("brew-site"))?.activity).toHaveLength(3);
    await desk(env).configure("brew-site", "off", { op: "put", item: { kind: "ability", key: "coding", body: { enabled: false } } }, "user");
    await box.durable({ ...merged, id: "merged:off" });
    expect(notes()).toEqual([text, text, text]);
    const tab = (await rows("SELECT tab FROM sessions WHERE id = ?", t.session))[0]!.tab;
    expect(await rows("SELECT tab FROM chat_messages WHERE role = 'note' ORDER BY rowid")).toEqual([{ tab }, { tab }, { tab: mainTab("brew-site") }]);
  });

  it("an object made before land work gets its new columns once, keeping its bots", async () => {
    await project([SANDBOX]);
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

describe("the machine pool", () => {
  const pool = () => env.GATEWAY as unknown as { usePool(answers: unknown): Promise<void>; poolSeen(): Promise<Record<string, unknown>[]> };
  const BREW = { provider: "sprites", cell: "bot-979", name: "brew-site", origin: "https://http--brew-site--default--bot-979.sprites.app" };
  const reports = async () => (await pool().poolSeen()).filter((c) => c.op === "report").map((c) => c.report as Record<string, unknown>);
  const welcome = (box: Box) => box.received.filter((f) => f.t === "welcome");
  const idle = (box: Box) => runInDurableObject(desk(env), (instance: Desk) => instance.confirmIdle("brew-site", 1));
  /** A box that says what it is doing, as every box under the pool does. */
  async function current(): Promise<Box> {
    const box = await project();
    await box.send({ t: "busy", why: [] });
    return box;
  }

  it("asks the pool to wake a sleeping bot, with the session to warm, instead of ringing its doorbell", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 3 } });
    const box = await project();
    await box.leave(1000, "leaving");
    await tick(1000);
    const t = await ask(box, "hi");
    const wakes = (await pool().poolSeen()).filter((c) => c.op === "wake");
    expect(wakes).toEqual([{ op: "wake", account: "owner", bot: "brew-site", machine: BREW, why: "message", warm: JSON.stringify({ id: t.session, fresh: true }) }]);
    expect(world.rings).toEqual([]);
    expect((await rows("SELECT generation FROM projects"))[0]).toEqual({ generation: 3 });
  });

  const USED_UP = "This month’s 15 compute hours on Free are used up. Upgrade to Plus to go on now.";
  const outOfHours = { kind: "paused", reason: "plan_limit", message: USED_UP, resetsAt: Date.UTC(2027, 0, 1) } as const;
  const PAUSED = `brew-site is paused. ${USED_UP} Its work is saved and goes on by itself when your hours reset on Jan 1.`;
  const wakesAsked = async () => (await pool().poolSeen()).filter((c) => c.op === "wake").length;
  const inInbox = async () => (await rows("SELECT text FROM chat_messages WHERE inbox IS NOT NULL")).map((r) => r.text);
  const paused = () => phone.events().filter((e) => e.kind === "bot").map((e) => e.bot.paused);
  const said = (word: Parameters<MachineSink["machineState"]>[2]) => runInDurableObject(desk(env), (instance: Desk) => instance.machineState("brew-site", word));

  it("says once that a bot is paused when its account has no compute time left, rings no more, and tries again on the next message (A20)", async () => {
    await pool().usePool({ wake: outOfHours });
    const box = await project();
    await box.leave(1000, "leaving");
    await tick(1000);
    await ask(box, "hi");
    for (let i = 0; i < 4; i++) await tick(15_000);
    expect(await wakesAsked()).toBe(1);
    expect(world.rings).toEqual([]);
    expect(notes()).toEqual([PAUSED]);
    expect(paused()).toEqual([false, true]);
    await ask(box, "again");
    expect(await wakesAsked()).toBe(2);
    expect(notes()).toEqual([PAUSED, PAUSED]);
    expect(await inInbox()).toEqual([PAUSED]);
    expect(paused()).toEqual([false, true, false, true]);
  });

  it("says nothing to someone who only types or opens the screen while the hours are used up, and tells of it as soon as they send", async () => {
    await pool().usePool({ wake: outOfHours });
    const box = await project();
    await box.leave(1000, "leaving");
    await tick(1000);
    await phone.send({ t: "focus", bot: "brew-site", composing: true });
    await vi.waitFor(async () => expect(await wakesAsked()).toBe(1));
    expect(await runInDurableObject(desk(env), (instance: Desk) => instance.openScreen("brew-site"))).toEqual({ error: USED_UP });
    expect(notes()).toEqual([]);
    expect(paused()).not.toContain(true);
    await ask(box, "hi");
    expect(await wakesAsked()).toBe(3);
    expect(notes()).toEqual([PAUSED]);
    await ask(box, "again");
    expect(await wakesAsked()).toBe(4);
    expect(paused().at(-1)).toBe(true);
  });

  it("tells of used-up hours once in the Inbox and with one push, however many bots they pause", async () => {
    const { sub, read } = await subscriber("https://push.example/phone");
    await desk(env).subscribe(sub, { device: "phone", session: "s_phone" });
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    const brew = await current();
    await ask(brew, "a long one");
    const seo = await Box.connect("bot-seo", { project: "seo", sprite: "seo", url: "https://http--seo--default--bot-979.sprites.app" });
    await tick(0);
    await phone.send({ t: "send", bot: "seo", clientId: "s1", text: "another long one" });
    await vi.waitFor(() => expect(seo.turns()).toHaveLength(1));
    for (const bot of ["brew-site", "seo"]) await runInDurableObject(desk(env), (instance: Desk) => instance.machineState(bot, outOfHours));
    await settle();
    expect((await rows("SELECT text FROM chat_messages WHERE inbox_ref = 'paused' ORDER BY id")).map((r) => r.text)).toEqual([PAUSED, PAUSED.replace("brew-site", "seo")]);
    expect(await inInbox()).toEqual([PAUSED]);
    await tick(0);
    expect(world.pushes).toHaveLength(1);
    expect(JSON.parse(await read(world.pushes[0]!.body)).body).toContain("brew-site is paused. This month’s 15 compute hours on Free are used up.");
  });

  it.each([
    ["visits", "The public preview from brew-site is closed, because visits to it used an hour of compute time. If you still need it, ask brew-site to share it again."],
    ["hours", "The public preview from brew-site is closed, because visits to it use compute hours and none are left. Once there are some, ask brew-site to share it again."],
  ] as const)("says in the bot's chat and the Inbox that nobody can open its preview any more (%s)", async (why, text) => {
    await project();
    await runInDurableObject(desk(env), (instance: Desk) => instance.pagesClosed("brew-site", why));
    await runInDurableObject(desk(env), (instance: Desk) => instance.pagesClosed("gone", why));
    expect(notes()).toEqual([text]);
    expect(await inInbox()).toEqual([text]);
  });

  it("goes on with a paused bot's work by itself once the account has compute time again (A20)", async () => {
    await pool().usePool({ wake: outOfHours });
    const box = await project();
    await box.leave(1000, "leaving");
    await tick(1000);
    const t = await ask(box, "hi");
    await pool().usePool({ wake: { kind: "waking", generation: 2 } });
    await runInDurableObject(desk(env), (instance: Desk) => instance.hoursBack());
    await settle();
    expect(await wakesAsked()).toBe(2);
    expect(paused().at(-1)).toBe(false);
    expect(await inInbox()).toEqual([]);
    const back = await Box.connect();
    expect(back.turns().map((f) => f.turn)).toEqual([t.turn]);
    await runInDurableObject(desk(env), (instance: Desk) => instance.hoursBack());
    expect(await wakesAsked()).toBe(2);
  });

  it("hangs up on a bot that ran out of compute time in the middle of its work, and says so where it works", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    const box = await current();
    const t = await ask(box, "a long one");
    await box.durable({ t: "started", turn: t.turn, session: t.session, at: now() });
    await said(outOfHours);
    await settle();
    expect(box.closed).toEqual({ code: 1000, reason: "sleeping" });
    expect(await rows("SELECT c.text, s.id AS session FROM chat_messages c JOIN sessions s ON s.tab = c.tab WHERE c.role = 'note'")).toEqual([{ text: PAUSED, session: t.session }]);
    for (let i = 0; i < 4; i++) await tick(15_000);
    expect(await wakesAsked()).toBe(0);
    await runInDurableObject(desk(env), (instance: Desk) => instance.hoursBack());
    await settle();
    expect(await wakesAsked()).toBe(1);
  });

  describe("that used all it may with nobody there", () => {
    const ALONE = "It used 5 compute hours in one go with nobody here. Its work waits right where it is.";
    const alone = { kind: "paused", reason: "alone", message: ALONE } as const;
    const shown = () => phone.events().filter((e) => e.kind === "bot").map((e) => [e.bot.paused, e.bot.alone ?? false]).at(-1);

    async function stopped() {
      await pool().usePool({ wake: { kind: "waking", generation: 1 } });
      const box = await current();
      const t = await ask(box, "a long one");
      await box.durable({ t: "started", turn: t.turn, session: t.session, at: now() });
      await said(alone);
      await settle();
      return t;
    }

    it("asks its owner to go on, and wakes for nothing else until they say so", async () => {
      const t = await stopped();
      expect(notes()).toEqual([`brew-site is paused. ${ALONE}`]);
      expect(await inInbox()).toEqual([`brew-site is paused. ${ALONE}`]);
      expect(shown()).toEqual([true, true]);
      await runInDurableObject(desk(env), (instance: Desk) => instance.hoursBack());
      await phone.send({ t: "focus", bot: "brew-site", composing: true });
      await runInDurableObject(desk(env), (instance: Desk) => instance.landWork(["cychien/brew-site"]));
      for (let i = 0; i < 4; i++) await tick(15_000);
      expect(await wakesAsked()).toBe(0);
      expect(shown()).toEqual([true, true]);

      await pool().usePool({ wake: { kind: "waking", generation: 2 } });
      await phone.send({ t: "retry", bot: "brew-site" });
      await vi.waitFor(async () => expect(await wakesAsked()).toBe(1));
      expect(shown()).toEqual([false, false]);
      expect(await inInbox()).toEqual([]);
      const back = await Box.connect();
      await back.durable({ t: "finished", turn: t.turn, session: t.session, at: now(), outcome: { kind: "done" }, reply: "Built.", usage: null });
      expect((await rows("SELECT state FROM turns WHERE id = ?", t.turn))[0]).toEqual({ state: "finished" });
    });

    it("goes on with the next message too, and says so again if it stops again", async () => {
      await stopped();
      await phone.send({ t: "send", bot: "brew-site", clientId: "m-on", text: "go on" });
      await vi.waitFor(async () => expect(await wakesAsked()).toBe(1));
      expect(shown()).toEqual([false, false]);
      await said(alone);
      await settle();
      expect(notes()).toHaveLength(2);
      expect(await inInbox()).toHaveLength(1);
    });

    it("tells the pool how long that is once its owner picks it", async () => {
      await pool().usePool({ wake: { kind: "waking", generation: 1 } });
      const box = await current();
      await ask(box, "a long one");
      const reported = async () => (await pool().poolSeen()).filter((c) => c.op === "report").map((c) => (c.report as { aloneMs?: number | null }).aloneMs);
      expect(await reported()).toEqual(expect.not.arrayContaining([expect.anything()]));
      for (const hours of [2, 0]) await phone.send({ t: "alone", bot: "brew-site", hours });
      await vi.waitFor(async () => expect((await reported()).slice(-2)).toEqual([2 * 3_600_000, null]));
      expect(phone.events().filter((e) => e.kind === "bot").map((e) => e.bot.aloneHours).slice(-2)).toEqual([2, 0]);
    });
  });

  it("says once a day that a bot uses compute hours fast", async () => {
    await project();
    const fast = (pace: number) => runInDurableObject(desk(env), (instance: Desk) => instance.usesFast("brew-site", pace));
    await fast(4.4);
    await tick(23 * 3_600_000);
    await fast(5);
    expect(notes()).toEqual(["This work keeps brew-site’s computer busy, so an hour of it uses about 4 compute hours."]);
    await tick(3_600_000);
    await fast(5.6);
    expect(notes()).toHaveLength(2);
    expect(await inInbox()).toEqual([]);
  });

  it("says in the chat and the Inbox, as nothing that waits for its owner, how far the compute hours are used", async () => {
    await project();
    const notice = { kind: "most", includedHours: 80, extra: null, resetsAt: Date.UTC(2027, 0, 10, 8) } as const;
    await runInDurableObject(desk(env), (instance: Desk) => instance.hoursNotice("brew-site", notice));
    expect(notes()).toEqual([expect.stringContaining("80% of this month’s 80 compute hours")]);
    const listed = await runInDurableObject(desk(env), (_, state) => state.storage.sql.exec("SELECT inbox FROM chat_messages WHERE inbox IS NOT NULL").toArray());
    expect(listed).toEqual([{ inbox: "notice" }]);
  });

  it("tells the pool which bots there are and what their chats' files take, and its owner once that is more than the plan includes", async () => {
    await project();
    const file = (size: number) => JSON.stringify([{ key: `att/brew-site/${crypto.randomUUID()}/a.png`, name: "a.png", size, mime: "image/png" }]);
    await runInDurableObject(desk(env), (_, state) => {
      for (const size of [3 * 1024 ** 2, 5 * 1024 ** 2]) state.storage.sql.exec("INSERT INTO chat_messages (bot, role, text, attachments, at) VALUES ('brew-site', 'owner', '', ?, ?)", file(size), now());
    });
    expect(await exports.ChatRpc.accountData(FOUNDER)).toEqual({ bots: ["brew-site"], filesBytes: 8 * 1024 ** 2 });
    const notice = { bytes: 31.4 * 1024 ** 3, includedBytes: 25 * 1024 ** 3, countsFrom: now() + 3 * 24 * 3_600_000, gbDaySeconds: 20 };
    for (const bot of ["brew-site", "deleted"]) await exports.ChatRpc.spaceNotice(FOUNDER, bot as BotId, notice);
    expect(notes()).toEqual([expect.stringContaining("take 31 GB, and your plan includes 25 GB")]);
    const listed = await runInDurableObject(desk(env), (_, state) => state.storage.sql.exec("SELECT inbox FROM chat_messages WHERE inbox IS NOT NULL").toArray());
    expect(listed).toEqual([{ inbox: "notice" }]);
  });

  it("tries a bot again soon that was stopped because nobody could say whether it has compute time", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 2 } });
    const box = await current();
    const t = await ask(box, "a long one");
    await box.durable({ t: "started", turn: t.turn, session: t.session, at: now() });
    await said({ kind: "stopped" });
    await settle();
    expect(box.closed).toEqual({ code: 1000, reason: "sleeping" });
    expect(await wakesAsked()).toBe(0);
    await tick(15_000);
    expect(await wakesAsked()).toBe(1);
    expect(notes()).toEqual([]);
  });

  it("leaves the pool's line when the owner stops the message it waited for", async () => {
    await pool().usePool({ wake: { kind: "queued", ahead: 0, behind: "account", share: 3 } });
    const box = await project();
    await box.leave(1000, "leaving");
    await tick(1000);
    await ask(box, "hi");
    const waiting = () => phone.events().filter((e) => e.kind === "bot").at(-1)?.bot.waiting;
    await vi.waitFor(() => expect(waiting()).toBe(3));
    await phone.send({ t: "stop", bot: "brew-site", tab: mainTab("brew-site") });
    await settle();
    expect((await pool().poolSeen()).filter((c) => c.op === "cancel")).toEqual([{ op: "cancel", account: "owner", bot: "brew-site", machine: BREW }]);
    expect(waiting()).toBeUndefined();
    for (let i = 0; i < 5; i++) await tick(15_000);
    expect(await wakesAsked()).toBe(1);
  });

  describe("with every slot of its account taken", () => {
    const QUEUED = { wake: { kind: "queued", ahead: 0, behind: "account", share: 3 } };
    const shown = () => phone.events().filter((e) => e.kind === "bot").map((e) => e.bot.waiting ?? null);
    const line = async () => (await pool().poolSeen()).filter((c) => c.op === "wake" || c.op === "cancel").map((c) => (c.op === "cancel" ? "leaves" : c.why));
    const type = () => phone.send({ t: "focus", bot: "brew-site", composing: true });
    const sleeping = async (answers: object = QUEUED) => {
      await pool().usePool(answers);
      const box = await project();
      await box.leave(1000, "leaving");
      await tick(1000);
      return box;
    };

    it("does not wait its turn for someone who only types, and does as soon as their message comes", async () => {
      const box = await sleeping();
      await type();
      await vi.waitFor(async () => expect(await line()).toEqual(["intent", "leaves"]));
      expect(shown()).not.toContain(3);
      await tick(2000);
      await ask(box, "hi");
      await vi.waitFor(() => expect(shown().at(-1)).toBe(3));
      expect(await line()).toEqual(["intent", "leaves", "message"]);
    });

    it("takes a message's place in line when it comes before the wake for the typing is answered", async () => {
      const box = await sleeping({ ...QUEUED, late: true });
      const sent = [type(), ask(box, "hi")];
      await vi.waitFor(async () => expect(await rows("SELECT state FROM turns")).toEqual([{ state: "queued" }]));
      await pool().usePool(QUEUED);
      await Promise.all(sent);
      await vi.waitFor(async () => expect(await line()).toEqual(["intent", "message"]));
      expect(shown().at(-1)).toBe(3);
    });

    it("asks again only once its last place in line is given up, or the new one would be", async () => {
      const box = await sleeping({ ...QUEUED, lateCancel: true });
      const typed = type();
      await vi.waitFor(async () => expect(await rows("SELECT rang_at FROM projects")).toEqual([{ rang_at: null }]));
      const asked = ask(box, "hi");
      await vi.waitFor(async () => expect(await rows("SELECT rings FROM projects")).toEqual([{ rings: 1 }]));
      expect(await line()).toEqual(["intent"]);
      await pool().usePool(QUEUED);
      await Promise.all([typed, asked]);
      await vi.waitFor(async () => expect(await line()).toEqual(["intent", "leaves", "message"]));
    });

    it("waits its turn for a terminal, and keeps it when a message is dropped meanwhile", async () => {
      const box = await sleeping();
      await phone.send({ t: "view", bot: "brew-site", tab: null, view: "terminal", cols: 100, rows: 30 });
      await vi.waitFor(() => expect(shown().at(-1)).toBe(3));
      const tab = await newSession();
      await ask(box, "hi", tab);
      await phone.send({ t: "stop", bot: "brew-site", tab });
      await settle();
      expect(await line()).toEqual(["terminal"]);
      expect(shown().at(-1)).toBe(3);
    });

    it("tells who opens its screen at once, and does not wait its turn for them", async () => {
      await sleeping();
      expect(await runInDurableObject(desk(env), (instance: Desk) => instance.openScreen("brew-site"))).toEqual({ error: "brew-site waits its turn: up to 3 of your bots run at once. Try again once another one is done." });
      await vi.waitFor(async () => expect(await line()).toEqual(["message", "leaves"]));
      expect(shown()).not.toContain(3);
    });
  });

  it("shows a bot waiting behind the account's own running bots until the pool admits it, asking again each minute and never giving up", async () => {
    await pool().usePool({ wake: { kind: "queued", ahead: 0, behind: "account", share: 10 } });
    const box = await project();
    await box.leave(1000, "leaving");
    await tick(1000);
    await ask(box, "hi");
    const waiting = () => phone.events().filter((e) => e.kind === "bot").map((e) => e.bot.waiting ?? null);
    await vi.waitFor(() => expect(waiting()).toContain(10));
    const wakes = async () => (await pool().poolSeen()).filter((c) => c.op === "wake").length;
    for (let i = 0; i < 3; i++) await tick(15_000);
    expect(await wakes()).toBe(1);
    for (let i = 0; i < 13; i++) await tick(15_000);
    expect(await wakes()).toBe(5);
    expect(notes()).toEqual([]);
    await runInDurableObject(desk(env), (instance: Desk) => instance.machineState("brew-site", { kind: "admitted", generation: 2 }));
    await vi.waitFor(() => expect(waiting().at(-1)).toBe(null));
    expect(world.rings).toEqual([]);
  });

  it.each([{ wake: { kind: "failed", message: "Refused" } }, { unavailable: true }])("never contacts Fly after a failed wake %j", async (answer) => {
    await pool().usePool(answer);
    const box = await project();
    await box.leave(1000, "leaving");
    await tick(1000);
    await ask(box, "hi");
    await tick(15_000);
    expect(await wakes()).toHaveLength(2);
    expect(world.rings).toEqual([]);
  });

  it("reports a turn as work and the owner's message as an interaction, then idle once the turn finished", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    const box = await current();
    const t = await ask(box, "hi");
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "hello", usage: null, at: now() });
    expect(await reports()).toEqual([
      { generation: 0, seq: 1, busy: ["box"], interactedAt: null, answeredAt: null, workDueAt: null },
      { generation: 0, seq: 2, busy: [], interactedAt: null, answeredAt: null, workDueAt: null },
      { generation: 0, seq: 3, busy: ["turn"], interactedAt: T0, answeredAt: null, workDueAt: null },
      { generation: 0, seq: 4, busy: [], interactedAt: T0, answeredAt: null, workDueAt: null },
    ]);
  });

  it("lets a bot sleep while a process stands by for its next conversation, which is no work", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    const box = await Box.connect("bot-brew", { caps: ["config", "warm"] });
    phone = await device();
    await box.send({ t: "busy", why: [] });
    const t = await ask(box, "hi");
    const standbys = () => box.received.filter((f) => f.t === "warm" && f.session.id !== t.session).length;
    expect(standbys()).toBe(0);
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "hello", usage: null, at: now() });
    expect(standbys()).toBe(1);
    expect((await reports()).map((r) => r.busy)).toEqual([["box"], [], ["turn"], []]);
    expect(await idle(box)).toBe("fenced");
  });

  it("counts a linked box that never says what it does as busy, until it hangs up", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    const box = await project();
    expect(await idle(box)).toBe("busy");
    await box.leave(1000, "leaving");
    await tick(1000);
    await vi.waitFor(async () => expect((await reports()).map((r) => r.busy)).toEqual([["box"], []]));
  });

  it("retries a lost idle report with its original stop time even if the chat stays silent", async () => {
    const wake = { kind: "waking", generation: 1 };
    await pool().usePool({ wake });
    const box = await current();
    const t = await ask(box, "hi");
    await tick(10_000);
    await pool().usePool({ wake, failReport: true });
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "hello", usage: null, at: now() });
    const last = (await reports()).at(-1)!;
    await pool().usePool({ wake });
    await tick(5_000);
    expect((await reports()).at(-1)).toEqual({ ...last, firstAttemptAt: T0 + 10_000 });
    expect(await rows("SELECT report_retry_at FROM projects")).toEqual([{ report_retry_at: null }]);
  });

  it("folds the box's own busy frames in, and drops them when its link closes", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    const box = await current();
    await box.send({ t: "busy", why: ["session", "land"] });
    await box.leave(1000, "leaving");
    await tick(1000);
    await vi.waitFor(async () => expect((await reports()).map((r) => r.busy)).toEqual([["box"], [], ["land", "session"], []]));
  });

  it("follows the pool's generation when a report names an older one", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 }, hold: { generation: 2, held: false } });
    await project();
    expect((await reports()).map((r) => [r.generation, r.seq])).toEqual([[0, 1], [2, 2]]);
  });

  it("tells a box to leave the lease to the pool once the pool answered a report", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    const first = await project();
    expect(welcome(first)).toEqual([{ t: "welcome", limitedUntil: null }]);
    await first.leave(1000, "leaving");
    await tick(1000);
    const second = await Box.connect();
    expect(welcome(second)).toEqual([{ t: "welcome", limitedUntil: null, caps: ["pool", "resumed"] }]);
  });

  it("keeps a bot with a turn in flight, and fences an idle one by closing its link", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    const box = await current();
    await runInDurableObject(desk(env), (_: Desk, state) => void state.storage.sql.exec("UPDATE projects SET generation = 1"));
    const t = await ask(box, "hi");
    expect(await idle(box)).toBe("busy");
    await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "hello", usage: null, at: now() });
    expect(await idle(box)).toBe("fenced");
    await settle();
    expect(box.closed).toEqual({ code: 1000, reason: "sleeping" });
  });

  /** An idle box the pool is about to put to sleep, asked to get its machine ready first. */
  async function resting(caps: string[] = []): Promise<{ box: Box; answer: Promise<IdleAnswer> }> {
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    const box = await Box.connect("bot-brew", { caps: ["rest", "warm", ...caps] });
    phone = await device();
    await box.send({ t: "busy", why: [] });
    await rows("UPDATE projects SET generation = 1");
    const answer = runInDurableObject(desk(env), (instance: Desk) => instance.confirmIdle("brew-site", 1));
    await vi.waitFor(() => expect(box.received.filter((f) => f.t === "rest")).toEqual([{ t: "rest" }]));
    return { box, answer };
  }

  it("lets a box get its machine ready before a sleep, on an open link", async () => {
    const { box, answer } = await resting();
    expect(box.closed).toBe(null);
    await box.send({ t: "rested" });
    expect(await answer).toBe("fenced");
    await settle();
    expect(box.closed).toEqual({ code: 1000, reason: "sleeping" });
  });

  it("tells the pool of a machine whose restart would end nothing the bot left running", async () => {
    const { box, answer } = await resting();
    await box.send({ t: "rested", restartable: true });
    expect(await answer).toBe("restartable");
  });

  it("answers a message sent while the machine gets ready to sleep at once, and lets it sleep no more", async () => {
    const { box, answer } = await resting();
    const t = await ask(box, "hi");
    expect(box.turns().map((f) => f.turn)).toEqual([t.turn]);
    await box.send({ t: "rested" });
    expect(await answer).toBe("busy");
    expect(box.closed).toBe(null);
  });

  it("keeps a machine awake whose conversation a person opens while it gets ready to sleep", async () => {
    const { box, answer } = await resting();
    await phone.send({ t: "focus", bot: "brew-site", composing: true });
    await box.send({ t: "rested" });
    expect(await answer).toBe("busy");
    expect(box.closed).toBe(null);
  });

  it("keeps a machine awake whose screen the owner opens while it gets ready to sleep", async () => {
    const { box, answer } = await resting(["screen"]);
    const opened = runInDurableObject(desk(env), (instance: Desk) => instance.openScreen("brew-site"));
    await vi.waitFor(() => expect(box.received.filter((f) => f.t === "screen")).toHaveLength(1));
    expect(await opened).toEqual({ ticket: expect.any(String) });
    await box.send({ t: "rested" });
    expect(await answer).toBe("busy");
    expect(box.closed).toBe(null);
  });

  it("keeps a machine awake while its owner waits for its screen, and rings again when it does not come", async () => {
    await asleep();
    const opened = runInDurableObject(desk(env), (instance: Desk) => instance.openScreen("brew-site"));
    await vi.waitFor(async () => expect(await wakes()).toHaveLength(1));
    expect(await runInDurableObject(desk(env), (instance: Desk) => instance.confirmIdle("brew-site", 1))).toBe("busy");
    await tick(15_000);
    expect(await wakes()).toHaveLength(2);
    const back = await Box.connect("bot-brew", { caps: ["screen"], resumed: true });
    expect(await opened).toEqual({ ticket: expect.any(String) });
    expect(back.received.filter((f) => f.t === "screen")).toHaveLength(1);
    await back.send({ t: "busy", why: [] });
    await back.leave(1000, "gone");
    await tick(60_000);
    expect(await wakes()).toHaveLength(2);
    expect(notes()).toEqual([]);
  });

  it("waits no longer for a box whose link closes while it gets ready", async () => {
    const { box, answer } = await resting();
    await box.leave(1001, "restarting");
    expect(await answer).toBe("fenced");
  });

  async function asleep(): Promise<Box> {
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    const box = await current();
    await rows("UPDATE projects SET generation = 1");
    expect(await idle(box)).toBe("fenced");
    await settle();
    return box;
  }

  /** The bots whose machines the pool was told run though they were let sleep. */
  const foundAwake = async () => ((await pool().poolSeen()) as { op: string; bot: string }[]).filter((call) => call.op === "awake").map((call) => call.bot);

  it("tells the pool of a machine that started anew from its disk while it was let sleep, and takes it", async () => {
    await asleep();
    expect(await foundAwake()).toEqual([]);
    const anew = await Box.connect("bot-brew");
    expect(anew.closed).toBe(null);
    expect(await foundAwake()).toEqual(["brew-site"]);
    await anew.leave(1001, "gone");
    await Box.connect("bot-brew");
    expect(await foundAwake()).toEqual(["brew-site"]);
  });

  it("takes a machine that resumed ahead of its doorbell only when it asked for the machine", async () => {
    const box = await asleep();
    const uninvited = await Box.connect("bot-brew", { resumed: true });
    expect(uninvited.closed).toEqual({ code: 1000, reason: "sleeping" });
    expect(uninvited.received).toEqual([]);
    expect(await foundAwake()).toEqual(["brew-site"]);
    expect(phone.events().filter((e) => e.kind === "bot").at(-1)!.bot.online).toBe(false);
    const t = await ask(box, "hi");
    const back = await Box.connect("bot-brew", { resumed: true });
    expect(welcome(back)).toEqual([{ t: "welcome", limitedUntil: null, caps: ["pool", "resumed"] }]);
    expect(back.turns().map((frame) => frame.turn)).toEqual([t.turn]);
  });

  it.each([
    ["waits in line", { wake: { kind: "queued", ahead: 0, behind: "cell" } }],
    ["was refused more time", { wake: { kind: "paused", reason: "plan_limit", message: "Out of credit." } }],
    ["did not answer", { wake: { kind: "failed", message: "No answer." } }],
    ["never reached the pool", { unavailable: true }],
  ])("takes no machine that resumed while its wake %s, until the pool lets it run", async (_why, answers) => {
    const box = await asleep();
    await pool().usePool(answers);
    const t = await ask(box, "hi");
    expect((await Box.connect("bot-brew", { resumed: true })).closed).toEqual({ code: 1000, reason: "sleeping" });
    await runInDurableObject(desk(env), (instance: Desk) => instance.machineState("brew-site", { kind: "admitted", generation: 2, why: "message" }));
    expect((await Box.connect("bot-brew", { resumed: true })).turns().map((frame) => frame.turn)).toEqual([t.turn]);
  });

  it("takes no machine that resumed after the pool paused it", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    const box = await current();
    await runInDurableObject(desk(env), (instance: Desk) => instance.machineState("brew-site", { kind: "paused", reason: "plan_limit", message: "Out of credit." }));
    await box.leave(1000, "gone");
    expect((await Box.connect("bot-brew", { resumed: true })).closed).toEqual({ code: 1000, reason: "sleeping" });
  });

  it("answers busy when a person interacted after the last report", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    const box = await current();
    await runInDurableObject(desk(env), (_: Desk, state) => void state.storage.sql.exec("UPDATE projects SET generation = 1, interacted_at = ?", T0 + 5));
    expect(await idle(box)).toBe("busy");
  });

  it("keeps a bot watched through a device's activity in its view", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    await current();
    setNow(T0 + 7000);
    await phone.send({ t: "active", bot: "brew-site" });
    expect((await reports()).at(-1)).toEqual({ generation: 0, seq: 3, busy: [], interactedAt: T0 + 7000, answeredAt: null, workDueAt: null });
  });

  describe("a conversation in front of a person", () => {
    const opened = { t: "focus", bot: "brew-site", opened: true };
    const asked = async () => (await pool().poolSeen()).filter((c) => c.op === "wake").map(({ why, warm }) => ({ why, warm: JSON.parse(String(warm)) }));
    const answer = async (box: Box, text = "hi") => {
      const t = await ask(box, text);
      await box.durable({ t: "finished", turn: t.turn, outcome: { kind: "done" }, reply: "hello", usage: null, at: now() });
      return t;
    };

    it("wakes its sleeping bot as they open it, with the conversation's process, and starts no work", async () => {
      await pool().usePool({ wake: { kind: "waking", generation: 1 } });
      const box = await current();
      const t = await answer(box);
      await rows("UPDATE projects SET generation = 1");
      expect(await idle(box)).toBe("fenced");
      await tick(60_000);
      await phone.send(opened);
      expect(await asked()).toEqual([{ why: "intent", warm: { id: t.session, fresh: false } }]);
      const back = await Box.connect("bot-brew", { resumed: true });
      await back.send({ t: "busy", why: [] });
      expect(back.turns()).toEqual([]);
      expect((await reports()).at(-1)).toMatchObject({ busy: [], interactedAt: now() });
    });

    it("leaves a new conversation they opened its process until they write in it, whatever else the bot does", async () => {
      await pool().usePool({ wake: { kind: "waking", generation: 1 } });
      const hello = { caps: ["config", "warm"], rev: 1 };
      const hints = (box: Box) => box.received.flatMap((f) => (f.t === "warm" ? [f.session] : []));
      await Box.connect("bot-brew");
      await rows("UPDATE projects SET rev = 1");
      const box = await Box.connect("bot-brew", hello);
      phone = await device();
      await box.send({ t: "busy", why: [] });
      await answer(box);
      const standby = hints(box).at(-1)!;
      await rows("UPDATE projects SET generation = 1");
      expect(await idle(box)).toBe("fenced");
      await tick(60_000);

      const tab = crypto.randomUUID();
      await phone.send({ t: "tab", op: "open", bot: "brew-site", tab });
      await phone.send({ ...opened, tab });
      expect(await asked()).toEqual([{ why: "intent", warm: standby }]);
      const back = await Box.connect("bot-brew", { ...hello, resumed: true });
      await back.send({ t: "busy", why: [] });
      expect(hints(back)).toEqual([standby]);

      await answer(back, "in the other conversation");
      expect(hints(back).at(-1)).toEqual(standby);

      await phone.send({ t: "send", bot: "brew-site", tab, clientId: "first", text: "hi" });
      const first = back.turns().find((f) => f.turn === "c:first")!;
      expect(first.session).toEqual(standby);
      await back.durable({ t: "finished", turn: first.turn, outcome: { kind: "done" }, reply: "hello", usage: null, at: now() });
      expect(hints(back).at(-1)!.id).not.toBe(standby.id);
    });

    it("wakes it once in ten minutes, however often they come back, until they write", async () => {
      await asleep();
      for (const _ of [1, 2, 3]) {
        await phone.send(opened);
        await phone.send({ t: "focus", bot: null });
        await tick(3 * 60_000);
      }
      expect(await asked()).toHaveLength(1);
      await tick(60_000);
      await phone.send(opened);
      expect(await asked()).toHaveLength(2);

      await tick(60_000);
      await phone.send({ t: "focus", bot: "brew-site", composing: true });
      expect(await asked()).toHaveLength(3);
      await tick(60_000);
      await phone.send(opened);
      expect(await asked()).toHaveLength(4);
    });

    it("leaves it asleep when a device only reconnects, or has another bot in front", async () => {
      await asleep();
      await phone.send({ t: "focus", bot: "brew-site" });
      await phone.send({ t: "focus", bot: "elsewhere", opened: true });
      expect(await asked()).toEqual([]);
    });

    it.each([
      ["its account has no hours left", "UPDATE projects SET told = 'paused'"],
      ["its machine is still being made", "UPDATE projects SET state = 'making'"],
      ["the model's usage limit holds", `INSERT OR REPLACE INTO settings (key, value) VALUES ('limited_until', '${T0 + 3_600_000}')`],
    ])("leaves it asleep while %s", async (_why, sql) => {
      await asleep();
      await rows(sql);
      await phone.send(opened);
      expect(await asked()).toEqual([]);
      expect(await rows("SELECT opened_at FROM projects")).toEqual([{ opened_at: null }]);
    });

    it("tells the pool when it last answered for as long as any device has it in front", async () => {
      await pool().usePool({ wake: { kind: "waking", generation: 1 } });
      const box = await current();
      const answeredAt = async () => (await reports()).at(-1)!.answeredAt;
      await phone.send(opened);
      await tick(1000);
      await answer(box);
      expect(await answeredAt()).toBe(T0 + 1000);

      const laptop = await device();
      await laptop.send(opened);
      await phone.send({ t: "focus", bot: null });
      expect(await answeredAt()).toBe(T0 + 1000);
      laptop.close();
      await vi.waitFor(async () => expect(await answeredAt()).toBe(null));

      await phone.send({ t: "focus", bot: "brew-site" });
      expect(await answeredAt()).toBe(T0 + 1000);
      await phone.send({ t: "focus", bot: "elsewhere" });
      expect(await answeredAt()).toBe(null);
      expect(await asked()).toEqual([]);
    });

    it("tells the pool nothing about a bot that sleeps as they look at it and leave", async () => {
      await pool().usePool({ wake: { kind: "waking", generation: 1 } });
      const box = await current();
      await rows("UPDATE projects SET generation = 1");
      await answer(box);
      expect(await idle(box)).toBe("fenced");
      await settle();
      const before = (await reports()).length;
      await phone.send({ t: "focus", bot: "brew-site" });
      await phone.send({ t: "focus", bot: null });
      expect(await reports()).toHaveLength(before);
    });
  });

  it("makes a new bot through the pool: placed on Fly Sprites, as an app from before the choice asks, under the name the Desk proposes, then started", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    phone = await device();
    await phone.send({ t: "make", clientId: "k1", name: "Fern", job: "Tend the ferns." });
    await settle();
    const calls = (await pool().poolSeen()).filter((c) => c.op === "place" || c.op === "make");
    expect(calls.map((c) => c.op)).toEqual(["place", "make"]);
    expect(calls[0]).toEqual({ op: "place", account: "owner", bot: "fern", preferred: "bot-fern", provider: "sprites" });
    expect(calls[1]!.spec).toEqual({ name: "Fern", warm: null });
    expect(await rows("SELECT name, sprite, state, generation FROM projects")).toEqual([{ name: "fern", sprite: "bot-fern", state: "making", generation: 1 }]);
    expect(await rows("SELECT value FROM settings WHERE key = 'pool_ok'")).toEqual([{ value: "1" }]);
  });

  it("records a claimed spare's name for the bot before its box can say hello", async () => {
    const spare = { provider: "sprites", cell: "bot-979", name: "spare-k3x9", origin: "https://http--spare-k3x9--default--bot-979.sprites.app" };
    await pool().usePool({ wake: { kind: "waking", generation: 1 }, place: { machine: spare } });
    phone = await device();
    await phone.send({ t: "make", clientId: "k1", name: "Fern", job: "" });
    await settle();
    expect(await rows("SELECT sprite, url FROM projects")).toEqual([{ sprite: "spare-k3x9", url: spare.origin }]);
    expect((await pool().poolSeen()).find((c) => c.op === "make")!.machine).toEqual(spare);
  });

  it("tells the owner a new bot starts once a computer is free when every one is busy", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 }, make: { kind: "waiting", ahead: 0 } });
    phone = await device();
    await phone.send({ t: "make", clientId: "k1", name: "Fern", job: "" });
    await settle();
    expect(phone.lines("fern").filter(([role]) => role === "note").map(([, text]) => text)).toEqual(["Fern starts once a computer is free. Waiting uses no compute hours."]);
  });

  it("tells the owner a new bot waiting behind the account's own running bots starts when one of them is done", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 }, make: { kind: "waiting", ahead: 0, behind: "account", share: 1 } });
    phone = await device();
    await phone.send({ t: "make", clientId: "k1", name: "Fern", job: "" });
    await settle();
    expect(phone.lines("fern").filter(([role]) => role === "note").map(([, text]) => text)).toEqual([
      "Fern starts as soon as one of your other bots is done. One of your bots runs at a time, and waiting uses no compute hours.",
    ]);
  });

  it("starts a queued new bot once the pool admits its create", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 }, make: { kind: "waiting", ahead: 0 } });
    phone = await device();
    await phone.send({ t: "make", clientId: "k1", name: "Fern", job: "" });
    await settle();
    await pool().usePool({ wake: { kind: "waking", generation: 1 } });
    await runInDurableObject(desk(env), (instance: Desk) => instance.machineState("fern", { kind: "admitted", generation: 1, why: "create" }));
    await settle();
    expect((await pool().poolSeen()).filter((c) => c.op === "make").map((c) => c.op)).toEqual(["make", "make"]);
    expect(await rows("SELECT state, generation FROM projects")).toEqual([{ state: "making", generation: 1 }]);
  });

  it("leaves a bot failed with the pool's reason when it cannot be placed", async () => {
    await pool().usePool({ wake: { kind: "waking", generation: 1 }, place: { error: "Every Fly organization of the pool is full. Register another on the gateway's admin page." } });
    phone = await device();
    await phone.send({ t: "make", clientId: "k1", name: "Fern", job: "" });
    await settle();
    expect((await rows("SELECT state FROM projects"))[0]).toEqual({ state: "failed" });
    expect(phone.lines("fern").filter(([role]) => role === "note").map(([, text]) => text)).toEqual(["Could not set up Fern: Every Fly organization of the pool is full. Register another on the gateway's admin page."]);
    await phone.send({ t: "delete", bot: "fern" });
    await settle();
    expect(await rows("SELECT name FROM projects")).toEqual([]);
  });
});

describe("a bot's harness", () => {
  const CLAUDE_MODELS = [{ value: "default", name: "Default", description: "Sonnet", efforts: ["low", "high"] }];
  const CODEX_MODELS = [{ value: "gpt-5.5", name: "GPT-5.5", description: "Frontier", efforts: ["low", "medium", "high"] }];

  it("starts a new session on the picked harness, and holds it for a box that does not have that harness", async () => {
    const old = await project();
    const first = await ask(old, "one");
    expect(old.turns().at(-1)!.session).toEqual({ id: first.session, fresh: true });
    await old.durable({ t: "finished", turn: first.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });

    await phone.send({ t: "harness", bot: "brew-site", harness: "codex" });
    expect(phone.events().filter((e) => e.kind === "bot").at(-1)!.bot).toMatchObject({ harness: "codex", harnesses: ["claude"], model: null });
    const follow = await ask(old, "two");
    expect(old.turns().at(-1)).toMatchObject({ turn: follow.turn, session: { id: first.session, fresh: false } });
    await old.durable({ t: "finished", turn: follow.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });

    const other = await newSession();
    const held = await ask(old, "three", other);
    await ask(old, "four", other);
    expect(old.turns().map((t) => t.turn)).toEqual([first.turn, follow.turn]);
    expect(notes()).toEqual(["brew-site is set to run on Codex, which its machine does not have yet. The message waits until it does, or switch the bot back in its settings."]);

    await old.leave(1000, "update");
    await tick(0);
    const updated = await Box.connect("bot-brew", { harnesses: ["claude", "codex"] });
    await tick(0);
    expect(updated.turns().map((t) => [t.turn, t.session])).toEqual([[held.turn, { id: held.session, fresh: true, harness: "codex" }]]);
    expect(phone.events().filter((e) => e.kind === "bot").at(-1)!.bot).toMatchObject({ harness: "codex", harnesses: ["claude", "codex"] });

    await phone.send({ t: "harness", bot: "brew-site", harness: "claude" });
    await updated.durable({ t: "finished", turn: held.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
    expect(updated.turns().at(-1)!.session).toEqual({ id: held.session, fresh: false });
  });

  it("keeps each harness's models and offers the bot's own, so a pick is checked against the harness it runs on", async () => {
    const box = await project();
    await box.send({ t: "models", models: CLAUDE_MODELS });
    await box.send({ t: "models", models: CODEX_MODELS, harness: "codex" });
    const told = () => phone.events().filter((e) => e.kind === "models").map((e) => e.models[0].value);
    expect(told()).toEqual(["default"]);

    await phone.send({ t: "model", bot: "brew-site", tab: null, model: "gpt-5.5", effort: "medium" });
    expect((await rows("SELECT model FROM projects"))[0]).toEqual({ model: null });

    await phone.send({ t: "harness", bot: "brew-site", harness: "codex" });
    expect(told()).toEqual(["default", "gpt-5.5"]);
    await phone.send({ t: "model", bot: "brew-site", tab: null, model: "gpt-5.5", effort: "medium" });
    expect((await rows("SELECT model, efforts FROM projects"))[0]).toEqual({ model: "gpt-5.5", efforts: '{"gpt-5.5":"medium"}' });

    const later = await device("cs_phone");
    expect(later.frames[0]!.models).toEqual({ "brew-site": CODEX_MODELS });
  });

  it("keeps a conversation on its harness when the bot's changes; a pick on another harness's list moves it, and a new session starts on the bot's", async () => {
    const box = await project();
    await box.send({ t: "hello", v: 1, project: "brew-site", sprite: "brew-site", url: "https://http--brew-site--default--bot-979.sprites.app", hot: [], repos: [], harnesses: ["claude", "codex"] });
    await box.send({ t: "models", models: [...CLAUDE_MODELS, { value: "opus", name: "Opus", description: "Opus", efforts: [] }] });
    await box.send({ t: "models", models: CODEX_MODELS, harness: "codex" });
    await phone.send({ t: "model", bot: "brew-site", tab: null, model: "opus", effort: null });
    const first = await ask(box, "one");
    await box.durable({ t: "finished", turn: first.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });

    await phone.send({ t: "harness", bot: "brew-site", harness: "codex" });
    await phone.send({ t: "model", bot: "brew-site", tab: null, model: "gpt-5.5", effort: "high" });
    const follow = await ask(box, "two");
    expect(box.turns().at(-1)).toMatchObject({ turn: follow.turn, session: { id: first.session, fresh: false }, choice: { model: "opus", effort: null } });
    await box.durable({ t: "finished", turn: follow.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });

    await phone.send({ t: "model", bot: "brew-site", tab: null, model: "gpt-5.5", effort: "high", harness: "codex" });
    expect((await rows("SELECT model, efforts FROM projects"))[0]).toEqual({ model: "gpt-5.5", efforts: '{"gpt-5.5":"high"}' });
    const moved = await ask(box, "three");
    expect(box.turns().at(-1)).toMatchObject({ turn: moved.turn, session: { id: first.session, fresh: false, harness: "codex" }, choice: { model: "gpt-5.5", effort: "high" } });
    await box.durable({ t: "finished", turn: moved.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });

    await phone.send({ t: "harness", bot: "brew-site", harness: "claude" });
    const fresh = await ask(box, "four", await newSession());
    expect(box.turns().at(-1)).toMatchObject({ turn: fresh.turn, session: { fresh: true }, choice: { model: null, effort: null } });
    expect(box.turns().at(-1)!.session.harness).toBeUndefined();
  });
});

describe("a conversation across harnesses", () => {
  const CLAUDE_MODELS = [{ value: "opus", name: "Opus", description: "Opus", efforts: [] }];
  const CODEX_MODELS = [{ value: "gpt-5.5", name: "GPT-5.5", description: "Frontier", efforts: [] }];

  async function both(): Promise<Box> {
    const box = await project();
    await box.send({ t: "hello", v: 1, project: "brew-site", sprite: "brew-site", url: "https://http--brew-site--default--bot-979.sprites.app", hot: [], repos: [], harnesses: ["claude", "codex"] });
    await box.send({ t: "models", models: CLAUDE_MODELS });
    await box.send({ t: "models", models: CODEX_MODELS, harness: "codex" });
    return box;
  }

  async function exchange(box: Box, text: string, reply: string): Promise<Box["turns"] extends () => (infer T)[] ? T : never> {
    const asked = await ask(box, text);
    const frame = box.turns().find((t) => t.turn === asked.turn)!;
    await box.durable({ t: "accepted", turn: asked.turn });
    await box.durable({ t: "finished", turn: asked.turn, outcome: { kind: "done" }, reply, usage: null, at: now() });
    return frame;
  }

  async function history(turn: string, args: object = {}) {
    const result = await call("/v1/box/change", {
      method: "POST", origin: null, headers: { authorization: "Bearer bot-brew" },
      body: JSON.stringify({ id: crypto.randomUUID(), turn, tool: "read_conversation", args }),
    });
    expect(result.status).toBe(200);
    return result.json<{ ok: boolean; text: string; attachment?: { key: string } }>();
  }

  it("hands over file-only messages and questions, with immutable file IDs that the bot's other chats can open too", async () => {
    const box = await both();
    const refs = [1, 2].map(size => ({ key: `att/brew-site/${crypto.randomUUID()}/same.bin`, name: "same.bin", mime: "application/octet-stream", size }));
    await phone.send({ t: "send", bot: "brew-site", clientId: "files", text: "", attachments: refs });
    const first = box.turns()[0]!;
    await box.durable({ t: "accepted", turn: first.turn });
    const question = { question: "Which?", context: "**North** is nearer; South is cheaper.", options: ["North", "South"], multi: false };
    await box.durable({ t: "ask", turn: first.turn, ...question });
    await box.durable({ t: "finished", turn: first.turn, outcome: { kind: "done" }, reply: "", usage: null, at: now() });
    await phone.send({ t: "model", bot: "brew-site", tab: null, model: "gpt-5.5", effort: null, harness: "codex" });
    const second = await ask(box, "second");
    await box.durable({ t: "accepted", turn: second.turn });
    const messages = box.turns().at(-1)!.handoff!.messages;
    expect(messages.map(m => m.role)).toEqual(["owner", "bot"]);
    expect(JSON.parse(messages[1]!.text)).toEqual(question);
    expect(messages[0]!.text).not.toContain("att/");
    const files = [...messages[0]!.text.matchAll(/"file":"([\d.]+)"/g)].map(m => m[1]!);
    expect(files).toHaveLength(2);
    await phone.send({ t: "send", bot: "brew-site", clientId: "later", text: "future", attachments: refs });
    const page = JSON.parse((await history(second.turn)).text);
    expect(page.messages.map((m: { text: string }) => m.text)).toEqual(["second", messages[1]!.text, messages[0]!.text]);
    expect(page.next).toBeNull();
    expect((await history(second.turn, { file: files[0] })).attachment).toEqual(refs[0]);
    expect((await history(second.turn, { file: files[1] })).attachment).toEqual(refs[1]);
    expect((await history(second.turn, { file: files[1] + "0" })).ok).toBe(false);
    expect((await history(second.turn, { file: files[0], session: first.session.id })).ok).toBe(false);
    expect((await history(first.turn)).ok).toBe(false);
    expect((await history("c:later")).ok).toBe(false);

    const tab = crypto.randomUUID();
    await phone.send({ t: "tab", bot: "brew-site", op: "open", tab });
    await phone.send({ t: "send", bot: "brew-site", tab, clientId: "other", text: "separate" });
    await box.durable({ t: "accepted", turn: "c:other" });
    expect(JSON.parse((await history("c:other")).text).messages).toHaveLength(1);
    expect((await history("c:other", { file: files[0] })).attachment).toEqual(refs[0]);
  });

  it("repairs a legacy handoff once on acceptance, without replaying instructions or losing its cursor", async () => {
    const box = await both();
    const ref = { key: `att/brew-site/${crypto.randomUUID()}/inventory.txt`, name: "inventory.txt", mime: "text/plain", size: 7 };
    await phone.send({ t: "send", bot: "brew-site", clientId: "legacy", text: "old instruction", attachments: [ref] });
    const first = box.turns()[0]!;
    await box.durable({ t: "accepted", turn: first.turn });
    await box.durable({ t: "ask", turn: first.turn, question: "Choose", options: ["A", "B"], multi: false });
    await box.durable({ t: "finished", turn: first.turn, outcome: { kind: "done" }, reply: "", usage: null, at: now() });
    await rows("UPDATE chat_messages SET context_seq = NULL WHERE role = 'card'");
    await rows("UPDATE harness_sessions SET context_version = 0 WHERE session = ?", first.session.id);
    const more = await ask(box, "again");
    const handoff = box.turns().at(-1)!.handoff!;
    expect(handoff.kind).toBe("delta");
    expect(handoff.messages).toEqual([]);
    expect(handoff.references).toContain("inventory.txt");
    expect(handoff.references).toContain('"options":["A","B"]');
    expect(handoff.references).not.toContain("old instruction");
    expect(await rows("SELECT context_version FROM harness_sessions")).toEqual([{ context_version: 0 }]);
    await box.durable({ t: "accepted", turn: more.turn });
    const file = /"file":"([\d.]+)"/.exec(handoff.references!)![1];
    expect((await history(more.turn, { file })).attachment).toEqual(ref);
    await box.durable({ t: "finished", turn: more.turn, outcome: { kind: "done" }, reply: "ok", usage: null, at: now() });
    expect((await exchange(box, "another", "ok")).handoff).toBeUndefined();
  });

  it("paginates the original messages past both the handoff and tool limits without breaking Unicode", async () => {
    const box = await both();
    const long = "a".repeat(11999) + "🧁".repeat(30000) + "end";
    await exchange(box, "long", long);
    await phone.send({ t: "model", bot: "brew-site", tab: null, model: "gpt-5.5", effort: null, harness: "codex" });
    const next = await ask(box, "x");
    await box.durable({ t: "accepted", turn: next.turn });
    expect(box.turns().at(-1)!.handoff).toMatchObject({ truncated: true, omitted: 1 });
    let cursor: string | null = null;
    const parts: string[] = [];
    do {
      const answer = await history(next.turn, cursor ? { cursor } : {});
      const page = JSON.parse(answer.text);
      for (const m of page.messages) if (m.role === "bot") parts.push(m.text);
      cursor = page.next;
    } while (cursor && parts.length < 10);
    expect(parts.join("")).toBe(long);
    expect(parts.every(s => !/[\uD800-\uDBFF]$/.test(s))).toBe(true);
    expect(cursor).toBeNull();
  });

  it("moves an idle conversation to Codex with what was said as a seed, warms Codex while the owner types, and back to Claude Code with only the difference", async () => {
    const box = await both();
    const first = await exchange(box, "my cat is called Miso", "Noted: Miso.");
    expect(first.handoff).toBeUndefined();

    await phone.send({ t: "model", bot: "brew-site", tab: null, model: "gpt-5.5", effort: null, harness: "codex" });
    await settle();
    expect((await wakes()).map(({ warm }) => ({ warm }))).toEqual([{ warm: { id: first.session.id, fresh: false, harness: "codex" } }]);
    expect(phone.events().filter((e) => e.kind === "tab").at(-1)!.tab).toMatchObject({ harness: "codex", model: "gpt-5.5" });

    const second = await exchange(box, "what is my cat called?", "Miso.");
    expect(second.session).toEqual({ id: first.session.id, fresh: false, harness: "codex" });
    expect(second.handoff).toEqual({
      kind: "seed",
      messages: [
        { role: "owner", text: "my cat is called Miso", at: T0, via: null },
        { role: "bot", text: "Noted: Miso.", at: T0, via: "claude" },
      ],
      omitted: 0,
    });
    const third = await exchange(box, "and the dog is Udon", "Noted: Udon.");
    expect(third.handoff).toBeUndefined();

    await phone.send({ t: "model", bot: "brew-site", tab: null, model: "opus", effort: null, harness: "claude" });
    const fourth = await exchange(box, "name both pets", "Miso and Udon.");
    expect(fourth.session).toEqual({ id: first.session.id, fresh: false });
    expect(fourth.handoff).toEqual({
      kind: "delta",
      messages: [
        { role: "owner", text: "what is my cat called?", at: T0, via: null },
        { role: "bot", text: "Miso.", at: T0, via: "codex" },
        { role: "owner", text: "and the dog is Udon", at: T0, via: null },
        { role: "bot", text: "Noted: Udon.", at: T0, via: "codex" },
      ],
      omitted: 0,
    });
    expect(await rows("SELECT harness, generation, through FROM harness_sessions ORDER BY harness")).toEqual([
      { harness: "claude", generation: 1, through: 8 },
      { harness: "codex", generation: 1, through: 6 },
    ]);
    expect(notes()).toEqual(["Moved to Codex.", "Moved to Claude Code."]);
  });

  it("starts the agent they pick ahead of their next message, though the bot sleeps", async () => {
    const box = await both();
    const { session } = await exchange(box, "hi", "hello");
    await box.leave(1000, "leaving");
    await tick(60_000);
    expect(await wakes()).toEqual([]);
    await phone.send({ t: "model", bot: "brew-site", tab: null, model: "gpt-5.5", effort: null, harness: "codex" });
    await vi.waitFor(async () => expect((await wakes()).map(({ warm }) => warm)).toEqual([{ id: session.id, fresh: false, harness: "codex" }]));
  });

  it("moves a conversation with a turn running once that turn finishes, waking nothing, and never hands over a message still queued", async () => {
    const box = await both();
    const first = await exchange(box, "one", "ok one");
    const running = await ask(box, "two");
    await box.durable({ t: "accepted", turn: running.turn });
    await phone.send({ t: "model", bot: "brew-site", tab: null, model: "gpt-5.5", effort: null, harness: "codex" });
    await phone.send({ t: "send", bot: "brew-site", clientId: "queued", text: "three" });
    await settle();
    expect(world.rings).toEqual([]);
    expect(box.turns().map((t) => t.turn)).toEqual([first.turn, running.turn]);

    await box.durable({ t: "finished", turn: running.turn, outcome: { kind: "done" }, reply: "ok two", usage: null, at: now() });
    const moved = box.turns().at(-1)!;
    expect(moved).toMatchObject({ turn: "c:queued", session: { harness: "codex" } });
    expect(moved.handoff!.messages.map((m) => m.text)).toEqual(["one", "ok one", "two", "ok two"]);
    expect(notes()).toEqual(["Moves to Codex after this reply."]);
  });

  it("seeds a harness again when the box lost its session, as a new generation, with the whole conversation", async () => {
    const box = await both();
    await exchange(box, "one", "ok one");
    await phone.send({ t: "model", bot: "brew-site", tab: null, model: "gpt-5.5", effort: null, harness: "codex" });
    await exchange(box, "two", "ok two");
    const lost = await ask(box, "three");
    expect(box.turns().at(-1)!.handoff).toBeUndefined();

    await box.send({ t: "reseed", turn: lost.turn });
    const again = box.turns().at(-1)!;
    expect(again.turn).toBe(lost.turn);
    expect(again.handoff).toEqual({ kind: "seed", messages: ["one", "ok one", "two", "ok two"].map((text, i) => ({ role: i % 2 ? "bot" : "owner", text, at: T0, via: i === 1 ? "claude" : i === 3 ? "codex" : null })), omitted: 0 });
    await box.durable({ t: "accepted", turn: lost.turn });
    expect(await rows("SELECT generation, through FROM harness_sessions WHERE harness = 'codex'")).toEqual([{ generation: 2, through: 5 }]);
  });
});

describe("a conversation in a terminal", () => {
  async function terminalBox(): Promise<Box> {
    const box = await project();
    await box.send({ t: "hello", v: 1, project: "brew-site", sprite: "brew-site", url: "https://http--brew-site--default--bot-979.sprites.app", hot: [], repos: [], caps: ["config", "terminal"] });
    return box;
  }

  async function said(box: Box, text: string, reply: string): Promise<Extract<DeskFrame, { t: "turn" }>> {
    const asked = await ask(box, text);
    const frame = box.turns().find((t) => t.turn === asked.turn)!;
    await box.durable({ t: "accepted", turn: asked.turn });
    await box.durable({ t: "finished", turn: asked.turn, outcome: { kind: "done" }, reply, usage: null, at: now() });
    return frame;
  }

  const views = () => phone.frames.filter((f) => f.t === "view");
  const lastTab = () => phone.events().filter((e) => e.kind === "tab").at(-1)!.tab;

  async function side(path: string, headers: Record<string, string>): Promise<{ status: number; ws: WebSocket | null; got: unknown[] }> {
    const res = await exports.default.fetch(new Request(`${APP}${path}`, { headers: { upgrade: "websocket", ...headers } }));
    const got: unknown[] = [];
    if (res.status !== 101 || !res.webSocket) return { status: res.status, ws: null, got };
    res.webSocket.accept();
    res.webSocket.addEventListener("message", (e) => void got.push(e.data));
    return { status: 101, ws: res.webSocket, got };
  }

  it("keeps a declined interaction visible without converting a later reply into a required terminal task", async () => {
    const box = await terminalBox();
    const asked = await ask(box, "Use another method if necessary");
    await box.durable({ t: "accepted", turn: asked.turn });
    const outcome = { kind: "done", nativeUnavailable: true };
    await box.durable({ t: "finished", turn: asked.turn, outcome, reply: "Complete.", usage: null, at: now() });
    const messages = phone.events().filter(e => e.kind === "message");
    expect(messages.at(-1)?.message).toMatchObject({ outcome, text: "Complete." });
    expect((await inbox("?filter=actions")).items).toEqual([]);
  });

  it("keeps the reply and offers native continuation in the same session from Needs you", async () => {
    const box = await terminalBox();
    const asked = await ask(box, "Open the native picker");
    const first = box.turns().at(-1)!;
    await box.durable({ t: "accepted", turn: asked.turn });
    await box.durable({ t: "finished", turn: asked.turn, outcome: { kind: "native-required" }, reply: "The workspace is ready.", usage: null, at: now() });
    expect(phone.lines("brew-site")).toEqual([["owner", "Open the native picker"], ["bot", "The workspace is ready."]]);
    expect((await inbox("?filter=actions")).items).toMatchObject([{ kind: "native", tab: mainTab("brew-site"), read: false }]);

    await phone.send({ t: "view", bot: "brew-site", tab: null, view: "terminal", cols: 100, rows: 30 });
    expect(box.received.filter((f) => f.t === "attach")).toEqual([
      { t: "attach", session: { id: first.session.id, fresh: false }, ticket: views().at(-1)!.terminal!.ticket, writerEpoch: 1, cols: 100, rows: 30, choice: { model: null, effort: null } },
    ]);
    await phone.send({ t: "view", bot: "brew-site", tab: null, view: "chat", cols: 100, rows: 30 });
    await box.durable({ t: "backfill", session: first.session.id, harness: "claude", writerEpoch: 1, after: null, cursor: "done-there", more: false, messages: [
      { id: "done-there", role: "bot", text: "The picker is done.", at: T0 },
    ] });
    expect(lastTab().view).toBeUndefined();
    expect(phone.lines("brew-site").at(-1)).toEqual(["bot", "The picker is done."]);
    await ask(box, "Continue from here");
    expect(box.turns().at(-1)!.session).toMatchObject({ id: first.session.id, fresh: false });
  });

  it("opens a native terminal before the first chat turn and keeps the new chat ready", async () => {
    const box = await terminalBox();
    await box.send({ t: "hello", v: 1, project: "brew-site", sprite: "brew-site", url: "https://http--brew-site--default--bot-979.sprites.app", hot: [], repos: [], caps: ["config", "terminal", "native-start"], harnesses: ["claude", "codex"] });
    await phone.send({ t: "view", bot: "brew-site", tab: null, view: "terminal", cols: 100, rows: 30 });
    const opened = box.received.filter((f) => f.t === "attach").at(-1);
    expect(opened).toMatchObject({ session: { fresh: true }, standalone: true, writerEpoch: 1 });
    expect(lastTab()).toMatchObject({ view: "terminal", standalone: true });
    const session = opened!.session.id;
    await phone.send({ t: "harness", bot: "brew-site", harness: "codex" });
    expect(lastTab()).toMatchObject({ view: "terminal", harness: "claude" });
    await phone.send({ t: "view", bot: "brew-site", tab: null, view: "chat", cols: 100, rows: 30 });
    await box.durable({ t: "backfill", session, harness: "claude", writerEpoch: 1, after: null, cursor: "separate", more: false, messages: [
      { id: "separate", role: "bot", text: "A separate native conversation", at: T0 },
    ] });
    expect(lastTab().view).toBeUndefined();
    expect(phone.lines("brew-site")).toEqual([]);
    await ask(box, "Read the workspace changes");
    expect(box.turns().at(-1)!.session).toMatchObject({ id: session, fresh: true, harness: "codex" });
  });

  it("follows a model the owner switches to in the terminal's TUI, so the tab shows it and the chat goes on with it", async () => {
    const box = await terminalBox();
    await box.send({ t: "models", models: [
      { value: "default", name: "Default", description: "Opus 5.5 · For complex work", efforts: ["low", "high"] },
      { value: "sonnet", name: "Sonnet", description: "Sonnet 5.5 · Most efficient", efforts: ["low"] },
      { value: "opus", name: "Opus", description: "Opus 5.5 · For complex work", efforts: ["low", "high"] },
    ] });
    const first = await said(box, "one", "ok one");
    await phone.send({ t: "model", bot: "brew-site", tab: null, model: "opus", effort: "high" });
    await phone.send({ t: "view", bot: "brew-site", tab: null, view: "terminal", cols: 100, rows: 30 });
    await settle();
    expect(lastTab()).toMatchObject({ view: "terminal", model: "opus", effort: "high" });

    await box.send({ t: "switched", session: first.session.id, writerEpoch: 0, model: "Sonnet 5.5" });
    await box.send({ t: "switched", session: first.session.id, writerEpoch: 1, model: "claude-opus-5-5" });
    await settle();
    expect(lastTab()).toMatchObject({ model: "opus", effort: "high" });
    await box.send({ t: "switched", session: first.session.id, writerEpoch: 1, model: "Sonnet 5.5" });
    await settle();
    expect(lastTab()).toMatchObject({ view: "terminal", model: "sonnet", effort: null });

    await phone.send({ t: "view", bot: "brew-site", tab: null, view: "chat", cols: 100, rows: 30 });
    await settle();
    await box.durable({ t: "backfill", session: first.session.id, harness: "claude", writerEpoch: 1, after: null, cursor: null, more: false, messages: [] });
    await settle();
    await box.send({ t: "switched", session: first.session.id, writerEpoch: 1, model: "claude-opus-5-5" });
    await said(box, "two", "ok two");
    expect(box.turns().at(-1)!.choice).toEqual({ model: "sonnet", effort: null });
  });

  it("opens an idle conversation in a terminal, holds the chat's turns meanwhile, and writes back what was said there", async () => {
    const box = await terminalBox();
    const first = await said(box, "one", "ok one");
    await phone.send({ t: "model", bot: "brew-site", tab: null, model: "sonnet", effort: "high" });
    await phone.send({ t: "view", bot: "brew-site", tab: null, view: "terminal", cols: 100, rows: 30 });
    await settle();
    const ticket = views().at(-1)!.terminal.ticket as string;
    expect(ticket).toMatch(/^tt_[A-Za-z0-9_-]{22}$/);
    expect(views().at(-1)).toEqual({ t: "view", bot: "brew-site", tab: mainTab("brew-site"), view: "terminal", terminal: { ticket }, reason: null });
    const opened = phone.frames.findIndex((f) => f.t === "event" && f.kind === "tab" && f.tab.ticket === ticket);
    expect(phone.frames.indexOf(views().at(-1)!)).toBeLessThan(opened);
    expect(box.received.filter((f) => f.t === "attach")).toEqual([
      { t: "attach", session: { id: first.session.id, fresh: false }, ticket, writerEpoch: 1, cols: 100, rows: 30, choice: { model: "sonnet", effort: "high" } },
    ]);
    expect(lastTab()).toMatchObject({ view: "terminal", ticket });

    expect((await side(`/v1/client/terminal/${ticket}`, { origin: "https://evil.example", cookie: "__Host-session=cs_phone" })).status).toBe(403);
    expect((await side(`/v1/box/terminal/${ticket}`, { authorization: "Bearer nobody" })).status).toBe(401);
    const screen = await side(`/v1/client/terminal/${ticket}`, { origin: APP, cookie: "__Host-session=cs_phone" });
    const pty = await side(`/v1/box/terminal/${ticket}`, { authorization: "Bearer bot-brew" });
    expect([screen.status, pty.status]).toEqual([101, 101]);
    await box.send({ t: "view", session: first.session.id, writerEpoch: 1, view: "terminal", reason: null });

    await phone.send({ t: "send", bot: "brew-site", clientId: "held", text: "two" });
    await settle();
    expect(box.turns().map((t) => t.turn)).toEqual([first.turn]);

    pty.ws!.close(1000, "the TUI ended");
    await vi.waitFor(() => expect(box.received.filter((f) => f.t === "detach")).toEqual([{ t: "detach", session: first.session.id, writerEpoch: 1 }]));
    await settle();
    expect(lastTab().view).toBe("returning");

    const page = { session: first.session.id, harness: "claude", writerEpoch: 1 };
    const s1 = await box.durable({ t: "backfill", ...page, after: null, cursor: "n2", more: true, messages: [
      { id: "n1", role: "owner", text: "in the terminal", at: T0 },
      { id: "n2", role: "bot", text: "done there", at: T0 },
    ] });
    const s2 = await box.durable({ t: "backfill", ...page, after: "n2", cursor: "n3", more: false, messages: [
      { id: "n2", role: "bot", text: "done there", at: T0 },
      { id: "n3", role: "bot", text: "and one more", at: T0 },
    ] });
    expect(box.acks().slice(-2)).toEqual([s1, s2]);
    expect(phone.lines("brew-site")).toEqual([
      ["owner", "one"], ["bot", "ok one"], ["owner", "two"], ["owner", "in the terminal"], ["bot", "done there"], ["bot", "and one more"],
    ]);
    expect(await rows("SELECT role, context_seq, via FROM chat_messages WHERE session = ? ORDER BY id", first.session.id)).toEqual([
      { role: "owner", context_seq: 1, via: null },
      { role: "bot", context_seq: 2, via: "claude" },
      { role: "owner", context_seq: null, via: null },
      { role: "owner", context_seq: 3, via: "claude" },
      { role: "bot", context_seq: 4, via: "claude" },
      { role: "bot", context_seq: 5, via: "claude" },
    ]);
    expect(await rows("SELECT native FROM native_messages ORDER BY native")).toEqual([{ native: "n1" }, { native: "n2" }, { native: "n3" }]);
    expect(await rows("SELECT writer, writer_epoch, terminal FROM sessions WHERE id = ?", first.session.id)).toEqual([{ writer: "chat", writer_epoch: 2, terminal: null }]);
    expect(lastTab().view).toBeUndefined();
    const held = box.turns().at(-1)!;
    expect(held.text).toBe("two");
    expect(held.handoff).toBeUndefined();
    expect(await rows("SELECT harness, through FROM harness_sessions")).toEqual([{ harness: "claude", through: 5 }]);
    await box.durable({ t: "accepted", turn: held.turn });
    expect(await rows("SELECT harness, through FROM harness_sessions")).toEqual([{ harness: "claude", through: 6 }]);
  });

  it("opens no terminal for a conversation never started or with a reply on its way, and gives one back when the box refuses it", async () => {
    const box = await terminalBox();
    await phone.send({ t: "view", bot: "brew-site", tab: null, view: "terminal", cols: 80, rows: 24 });
    expect(views().at(-1)).toMatchObject({ view: "chat", terminal: null, reason: "This conversation has not started yet. Send it a message first, then open it in a terminal." });

    const first = await said(box, "one", "ok one");
    const running = await ask(box, "two");
    await box.durable({ t: "accepted", turn: running.turn });
    await phone.send({ t: "view", bot: "brew-site", tab: null, view: "terminal", cols: 80, rows: 24 });
    expect(views().at(-1)).toMatchObject({ view: "chat", terminal: null, reason: "A reply is still on its way. Open the terminal once it is done." });
    await box.durable({ t: "finished", turn: running.turn, outcome: { kind: "done" }, reply: "ok two", usage: null, at: now() });

    await phone.send({ t: "view", bot: "brew-site", tab: null, view: "terminal", cols: 80, rows: 24 });
    await box.send({ t: "view", session: first.session.id, writerEpoch: 0, view: "chat", reason: "an old epoch" });
    expect(lastTab().view).toBe("terminal");
    await box.send({ t: "view", session: first.session.id, writerEpoch: 1, view: "chat", reason: "Background work of the last reply still runs. Open the terminal once it is done." });
    expect(notes()).toEqual(["Background work of the last reply still runs. Open the terminal once it is done."]);
    expect(lastTab().view).toBeUndefined();
    expect(await rows("SELECT writer, writer_epoch FROM sessions WHERE id = ?", first.session.id)).toEqual([{ writer: "chat", writer_epoch: 2 }]);
  });

  it("drops a page of another epoch, asks for a page that skips ahead again, and closes the terminal when the owner goes back to the chat", async () => {
    const box = await terminalBox();
    const first = await said(box, "one", "ok one");
    await phone.send({ t: "view", bot: "brew-site", tab: null, view: "terminal", cols: 80, rows: 24 });
    await phone.send({ t: "view", bot: "brew-site", tab: null, view: "chat", cols: 80, rows: 24 });
    await settle();
    expect(box.received.filter((f) => f.t === "detach")).toEqual([{ t: "detach", session: first.session.id, writerEpoch: 1 }]);

    const page = { session: first.session.id, harness: "claude", more: true, messages: [] };
    await box.durable({ t: "backfill", ...page, writerEpoch: 0, after: null, cursor: "x" });
    await box.durable({ t: "backfill", ...page, writerEpoch: 1, after: null, cursor: "a" });
    await box.durable({ t: "backfill", ...page, writerEpoch: 1, after: "z", cursor: "b" });
    expect(box.received.filter((f) => f.t === "resend")).toEqual([{ t: "resend", session: first.session.id, writerEpoch: 1, after: "a" }]);
    await box.durable({ t: "backfill", ...page, writerEpoch: 1, after: null, cursor: "a" });
    expect(box.received.filter((f) => f.t === "resend")).toHaveLength(1);
    expect(box.acks()).toHaveLength(6);
    expect(lastTab().view).toBe("returning");
    await box.durable({ t: "backfill", ...page, writerEpoch: 1, after: "a", cursor: "a", more: false });
    expect(lastTab().view).toBeUndefined();
  });

  it("wakes a sleeping box for a terminal and attaches once it dials, and gives the conversation back from a box with no terminals", async () => {
    const box = await terminalBox();
    const first = await said(box, "one", "ok one");
    await box.leave(1000, "leaving");
    await settle();
    await phone.send({ t: "view", bot: "brew-site", tab: null, view: "terminal", cols: 90, rows: 20 });
    await settle();
    expect(await wakes()).toHaveLength(1);
    const ticket = views().at(-1)!.terminal.ticket as string;

    const back = await Box.connect("bot-brew", { caps: ["config", "terminal"] });
    expect(back.received.filter((f) => f.t === "attach")).toEqual([{ t: "attach", session: { id: first.session.id, fresh: false }, ticket, writerEpoch: 1, cols: 90, rows: 20, choice: { model: null, effort: null } }]);

    const old = await Box.connect("bot-brew", { caps: ["config"] });
    expect(old.received.filter((f) => f.t === "attach")).toEqual([]);
    expect(notes()).toEqual(["This bot's machine cannot open a terminal yet. It can once its software is updated."]);
    expect(await rows("SELECT writer, writer_epoch FROM sessions WHERE id = ?", first.session.id)).toEqual([{ writer: "chat", writer_epoch: 2 }]);
  });
});
