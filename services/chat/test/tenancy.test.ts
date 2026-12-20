import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FOUNDER, accountId } from "../../gateway/src/identity";
import { Desk, desk, deskOf } from "../src/desk";
import { Box, call, device, fakeWorld, now, reset, rows, tick } from "./harness";

const other = accountId("aaaaaaaaaaaaaaaa");

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("keeps a conversation writable through repeated upgrades", async () => {
  expect(deskOf(env, FOUNDER).id.equals(env.DESK.idFromName("owner"))).toBe(true);
  expect(deskOf(env, other).id.equals(desk(env).id)).toBe(false);
  const box = await Box.connect("bot-brew", { caps: ["config"] });
  await tick(0);
  const phone = await device();
  let held = 0;
  async function turn(text: string) {
    await phone.send({ t: "send", bot: "brew-site", clientId: text, text });
    const sync = box.received.filter((f) => f.t === "sync").at(-1);
    if (sync?.t === "sync" && sync.rev !== held) {
      held = sync.rev;
      await box.send({ t: "synced", rev: held, ok: true, detail: null });
    }
    const turn = "c:" + text;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "reply " + text, usage: null, at: now() });
  }
  await turn("before");
  await runInDurableObject(desk(env), (_, state) => {
    const sql = state.storage.sql;
    new Desk(state, env);
    new Desk(state, env);
    const counts = { projects: 1, sessions: 1, tabs: 1, turns: 1, chat_messages: 2 };
    const audit = sql.exec<{ value: string }>("SELECT value FROM settings WHERE key='bucky_schema_v1'").one();
    expect(JSON.parse(audit.value)).toEqual({ before: counts, after: counts });
    expect(sql.exec("SELECT harness, writer, context_seq FROM sessions").one()).toEqual({ harness: "claude", writer: "chat", context_seq: 2 });
  });
  await turn("after");
  expect(await rows("SELECT COUNT(*) AS n FROM sessions")).toEqual([{ n: 1 }]);
  const fresh = await device("cs_phone", null);
  const snapshot = fresh.frames.find(frame => frame.t === "snapshot")!;
  expect(snapshot.messages.map((m: { role: string; text: string }) => [m.role, m.text])).toEqual([["owner", "before"], ["bot", "reply before"], ["owner", "after"], ["bot", "reply after"]]);
});

it("brings a Desk that migrated before a table or column was added up to date on its next start", async () => {
  await Box.connect("bot-brew");
  await runInDurableObject(desk(env), (_, state) => {
    const sql = state.storage.sql;
    new Desk(state, env);
    const audit = sql.exec<{ value: string }>("SELECT value FROM settings WHERE key='bucky_schema_v1'").one().value;
    sql.exec("DROP TABLE connections");
    sql.exec("ALTER TABLE turns DROP COLUMN info_told");
    new Desk(state, env);
    expect(sql.exec("SELECT name FROM sqlite_master WHERE name = 'connections'").toArray()).toEqual([{ name: "connections" }]);
    expect(sql.exec("SELECT name FROM pragma_table_info('turns') WHERE name = 'info_told'").toArray()).toEqual([{ name: "info_told" }]);
    expect(sql.exec<{ value: string }>("SELECT value FROM settings WHERE key='bucky_schema_v1'").one().value).toBe(audit);
  });
});

it("gives a conversation from before context positions its messages in order, once, leaving a queued message out", async () => {
  const box = await Box.connect("bot-brew", { caps: ["config"] });
  await tick(0);
  const phone = await device();
  for (const text of ["one", "two"]) {
    await phone.send({ t: "send", bot: "brew-site", clientId: text, text });
    await box.durable({ t: "accepted", turn: "c:" + text });
    await box.durable({ t: "finished", turn: "c:" + text, outcome: { kind: "done" }, reply: "re " + text, usage: null, at: now() });
  }
  await phone.send({ t: "send", bot: "brew-site", clientId: "busy", text: "busy" });
  await box.durable({ t: "accepted", turn: "c:busy" });
  await phone.send({ t: "send", bot: "brew-site", clientId: "queued", text: "queued" });
  await runInDurableObject(desk(env), (_, state) => {
    const sql = state.storage.sql;
    sql.exec("UPDATE chat_messages SET context_seq = NULL, via = NULL");
    sql.exec("UPDATE sessions SET context_seq = 0");
    sql.exec("DELETE FROM harness_sessions");
    sql.exec("DELETE FROM settings WHERE key = 'context_positions'");
    sql.exec("UPDATE projects SET harness = 'codex'");
    sql.exec("INSERT INTO sessions (id, project, tab, created_at, last_turn_at, fresh, harness) VALUES ('new-one', 'brew-site', 'main:brew-site', 1, 1, 1, 'claude')");
    new Desk(state, env);
    new Desk(state, env);
    expect(sql.exec("SELECT text, context_seq, via FROM chat_messages ORDER BY id").toArray()).toEqual([
      { text: "one", context_seq: 1, via: null },
      { text: "re one", context_seq: 2, via: "claude" },
      { text: "two", context_seq: 3, via: null },
      { text: "re two", context_seq: 4, via: "claude" },
      { text: "busy", context_seq: 5, via: null },
      { text: "queued", context_seq: null, via: null },
    ]);
    expect(sql.exec("SELECT id, harness, context_seq FROM sessions ORDER BY fresh").toArray().map((r) => [r.id === "new-one", r.harness, r.context_seq])).toEqual([[false, "claude", 5], [true, "codex", 0]]);
    expect(sql.exec("SELECT harness, generation, through FROM harness_sessions").toArray()).toEqual([{ harness: "claude", generation: 1, through: 5 }]);
  });
});

it("delivers old and new notices to the founder and keeps another account's out", async () => {
  await Box.connect("bot-brew");
  await tick(0);
  const notice = { kind: "grant", machine: "brew-site", session: null, label: "test", capUsd: 1, commands: 0, approveUrl: "https://gw.test" } as const;
  await exports.ChatRpc.notice({ ...notice, grant: "g_old" });
  await exports.ChatRpc.notice({ ...notice, grant: "g_new" }, FOUNDER);
  await exports.ChatRpc.notice({ ...notice, grant: "g_other" }, other);
  expect(await rows("SELECT id FROM asks ORDER BY at, id")).toEqual([{ id: "g_new" }, { id: "g_old" }]);
  expect(await rows("SELECT COUNT(*) AS n FROM chat_messages WHERE text LIKE 'Needs your OK%'")).toEqual([{ n: 2 }]);
});

it("denies new tokens and sessions at all founder-only chat entrances", async () => {
  const headers = { authorization: "Bearer bk1.test.owner.brew.1.bad", upgrade: "websocket" };
  for (const path of ["connect", "attachments/att/brew/a"]) expect((await call("/v1/box/" + path, { headers })).status).toBe(401);
  for (const path of ["me", "connect", "bots/brew/messages", "attachments/att/brew/a", "turns/t/transcript", "library", "push"]) {
    expect((await call("/v1/client/" + path, { session: "cs2.owner.bad", headers })).status).toBe(401);
  }
});

it("a Desk names its own account to the machine pool from the name it was reached by", async () => {
  const other = accountId("abcdefghijklmnop");
  expect(await runInDurableObject(deskOf(env, other), (instance: Desk) => (instance as unknown as { account(): string }).account())).toBe("abcdefghijklmnop");
  expect(await runInDurableObject(deskOf(env, FOUNDER), (instance: Desk) => (instance as unknown as { account(): string }).account())).toBe("owner");
});
