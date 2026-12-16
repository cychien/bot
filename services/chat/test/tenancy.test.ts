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
  const box = await Box.connect("bot-brew");
  await tick(0);
  const phone = await device();
  async function turn(text: string) {
    await phone.send({ t: "send", bot: "brew-site", clientId: text, text });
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
    expect(sql.exec("SELECT harness, writer, context_seq FROM sessions").one()).toEqual({ harness: "claude", writer: "chat", context_seq: 0 });
  });
  await turn("after");
  expect(await rows("SELECT COUNT(*) AS n FROM sessions")).toEqual([{ n: 1 }]);
  const fresh = await device("cs_phone", null);
  const snapshot = fresh.frames.find(frame => frame.t === "snapshot")!;
  expect(snapshot.messages.map((m: { role: string; text: string }) => [m.role, m.text])).toEqual([["owner", "before"], ["bot", "reply before"], ["owner", "after"], ["bot", "reply after"]]);
});

it("delivers old and new notices to the founder and keeps another account's card out", async () => {
  await Box.connect("bot-brew");
  await tick(0);
  const notice = { kind: "grant", machine: "brew-site", session: null, label: "test", capUsd: 1, commands: 0, approveUrl: "https://gw.test" } as const;
  await exports.ChatRpc.notice({ ...notice, grant: "g_old" });
  await exports.ChatRpc.notice({ ...notice, grant: "g_new" }, FOUNDER);
  await exports.ChatRpc.notice({ ...notice, grant: "g_other" }, other);
  expect(await rows("SELECT card_id FROM chat_messages ORDER BY id")).toEqual([{ card_id: "g_old" }, { card_id: "g_new" }]);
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
