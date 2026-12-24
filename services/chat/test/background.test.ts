// Work that routines and events set off with nobody there: what the Desk tells the pool about it, which decides how long
// a machine stays awake for it and what of that the account pays for.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorEvent } from "../../gateway/src/connector";
import type { BotId } from "../../gateway/src/identity";
import type { LivenessReport } from "../../gateway/src/machine";
import type { Settings } from "../src/config";
import { desk } from "../src/desk";
import { Box, T0, call, device, fakeWorld, gateway, now, reset, rows, tick, wakes, withCoding } from "./harness";

beforeEach(async () => {
  await reset();
  fakeWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DUE = T0 + 5 * MINUTE + 1123;
const CAPS = ["config", "info", "check", "terminal", "native-start"];
const infoPath = "/v1/client/bots/brew-site/info";
const OPENED = { t: "focus", bot: "brew-site", opened: true };

const pool = () => env.GATEWAY as unknown as { usePool(answers: unknown): Promise<void> };
const waking = (generation: number) => pool().usePool({ wake: { kind: "waking", generation } });
const seen = async <T,>(op: string) => (await gateway().poolSeen()).filter((c) => c.op === op) as unknown as T[];
const whys = async () => (await seen<{ why: string }>("wake")).map((c) => c.why);
const reports = async () => (await seen<{ report: LivenessReport }>("report")).map((c) => c.report);
const busy = async () => (await reports()).at(-1)!.busy;

async function owner(change: unknown): Promise<Settings & { error?: string }> {
  const { rev: base } = (await (await call(infoPath, { session: "cs_phone" })).json()) as Settings;
  return (await call(infoPath, { session: "cs_phone", method: "POST", body: JSON.stringify({ request: crypto.randomUUID(), base, change }) })).json();
}

async function synced(box: Box): Promise<void> {
  const settings = (await (await call(infoPath, { session: "cs_phone" })).json()) as Settings;
  if (!settings.synced) await box.send({ t: "synced", rev: settings.rev, ok: true, detail: null });
}

const routine = (key = "morning", cron = "5-59/5 * * * *", extra: Record<string, unknown> = {}) => ({
  op: "put",
  item: { kind: "automation", key, body: { title: `The ${key}`, prompt: `Do the ${key}`, trigger: { on: "schedule", cron, timezone: "UTC" }, ...extra } },
});

/** The clock moves on in small steps, so that rings go out when they are due. */
async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 5_000) await tick(Math.min(left, 5_000));
}

/** A bot with these settings that does nothing, its machine in its first generation. */
async function idle(...changes: unknown[]): Promise<Box> {
  await waking(1);
  const box = await Box.connect("bot-brew", { caps: CAPS });
  await tick(0);
  for (const change of changes) expect((await owner(change)).error).toBeUndefined();
  await synced(box);
  await rows("UPDATE projects SET generation = 1");
  await box.send({ t: "busy", why: [] });
  return box;
}

async function asleep(...changes: unknown[]): Promise<void> {
  await idle(...changes);
  expect(await runInDurableObject(desk(env), (instance) => instance.confirmIdle("brew-site", 1))).toBe("fenced");
  await waking(2);
}

const back = (caps = CAPS) => Box.connect("bot-brew", { caps, resumed: true });

const event = (id: string): ConnectorEvent => ({
  id, kind: "slack.message", bot: "brew-site" as BotId, connection: "slack", actor: { id: "U9", name: "Max", isOwner: false }, place: "C1",
  source: "Slack #garden", text: "the form is broken", fields: { thread: "no" }, reply: null, at: T0,
});

describe("a wake for work that nobody waits for", () => {
  it.each([["", {}], [" with a check", { check: "#!/bin/sh\necho hi" }]])("says that a routine%s asks for it", async (_what, extra) => {
    await asleep(routine("morning", undefined, extra));
    await tick(DUE - T0);
    await tick(15_000);
    expect(await whys()).toEqual(["automation", "automation"]);
  });

  it("says that an event asks for it", async () => {
    await runInDurableObject(desk(env), (_, state) => {
      state.storage.sql.exec("INSERT INTO connections (bot, id, provider, label, can_ask, at) VALUES ('brew-site', 'slack', 'slack', 'Garden Co', '[]', 0)");
    });
    await asleep(routine("triage", undefined, { trigger: { on: "event", connection: "slack", event: "slack.message", place: "C1", from: "anyone" } }));
    await desk(env).trigger([event("Ev1")]);
    await tick(15_000);
    expect(await whys()).toEqual(["event", "event"]);
  });

  it("says that GitHub's news of a pull request asks for it", async () => {
    const box = await Box.connect("bot-brew", { caps: CAPS, repos: ["cychien/land-sandbox"] });
    await withCoding();
    await box.leave(1000, "sleep");
    await waking(2);
    await desk(env).landWork(["cychien/land-sandbox"]);
    await tick(15_000);
    expect(await whys()).toEqual(["event", "event"]);
  });

  it("is a person's as soon as one waits for any of it", async () => {
    await asleep(routine());
    await tick(DUE - T0);
    await (await device()).send({ t: "send", bot: "brew-site", clientId: "hi", text: "Are you there?" });
    await tick(15_000);
    expect(await whys()).toEqual(["automation", "message"]);
  });
});

describe("what the pool hears of background work", () => {
  it("is when its computer is needed next, which a check in the cloud never does", async () => {
    const box = await idle(routine("seats", "5-59/5 * * * *", { check: "() => null" }));
    expect((await reports()).at(-1)!.workDueAt).toBeNull();
    for (const change of [routine("tickets", "30 * * * *", { check: "#!/bin/sh\nls" }), routine("report", "20 * * * *")]) expect((await owner(change)).error).toBeUndefined();
    await synced(box);
    expect(new Date((await reports()).at(-1)!.workDueAt!).getUTCMinutes()).toBe(20);
  });

  it("is that a person came, once they open a terminal beside a run", async () => {
    await idle(routine());
    const phone = await device();
    await tick(DUE - T0);
    expect(await reports()).not.toContainEqual(expect.objectContaining({ interactedAt: expect.any(Number) }));
    expect(await busy()).toContain("turn");
    await phone.send({ t: "view", bot: "brew-site", tab: null, view: "terminal", cols: 100, rows: 30 });
    expect(phone.frames.filter((f) => f.t === "view").at(-1)).toMatchObject({ view: "terminal", reason: null });
    expect((await reports()).at(-1)).toMatchObject({ interactedAt: now() });
  });

  it.each([
    ["a run", {}, "turn"],
    ["a check", { check: "#!/usr/bin/env bash\ncurl -fsS https://example.com" }, "check"],
  ])("is that a person came, once they open the conversation beside %s, and not when a device only reconnects", async (_beside, extra, reason) => {
    await idle(routine("morning", "5-59/5 * * * *", extra));
    const phone = await device();
    await tick(DUE - T0);
    expect(await busy()).toContain(reason);
    await phone.send({ t: "focus", bot: "brew-site" });
    expect((await reports()).at(-1)).toMatchObject({ interactedAt: null });
    await tick(1000);
    await phone.send(OPENED);
    const cameAt = now();
    expect((await reports()).at(-1)).toMatchObject({ busy: expect.arrayContaining([reason]), interactedAt: cameAt });
    await tick(1000);
    await phone.send(OPENED);
    expect((await reports()).at(-1)).toMatchObject({ interactedAt: cameAt });
  });

  it("changes nothing as they open the conversation of a bot that is idle, or that works for them already", async () => {
    await idle();
    const phone = await device();
    await phone.send(OPENED);
    expect((await reports()).at(-1)).toMatchObject({ busy: [], interactedAt: null });
    await phone.send({ t: "send", bot: "brew-site", tab: null, clientId: "mine", text: "hi" });
    const askedAt = now();
    expect((await reports()).at(-1)).toMatchObject({ busy: expect.arrayContaining(["turn"]), interactedAt: askedAt });
    await tick(1000);
    await phone.send(OPENED);
    expect((await reports()).at(-1)).toMatchObject({ interactedAt: askedAt });
  });

  it("is whether its machine may be frozen the moment it has nothing to do, as the box says", async () => {
    await waking(1);
    for (const [caps, freezable] of [[CAPS, undefined], [[...CAPS, "freeze"], true]] as const) {
      const box = await Box.connect("bot-brew", { caps: [...caps] });
      await box.send({ t: "busy", why: [] });
      expect((await reports()).at(-1)).toMatchObject({ busy: [] });
      expect((await reports()).at(-1)!.freezable).toBe(freezable);
    }
  });

  it("is nothing before the box is there, as a machine with nothing to do goes right back to sleep", async () => {
    await asleep(routine(), routine("other", "6 * * * *"));
    const before = (await reports()).length;
    await tick(DUE - T0);
    await tick(2 * MINUTE);
    expect((await reports()).slice(before).filter((r) => r.generation === 2)).toEqual([]);
    const box = await back();
    expect((await reports()).slice(before).filter((r) => r.generation === 2).map((r) => r.busy)).toEqual([["box"], ["box", "turn"]]);
    expect(box.turns()).toHaveLength(2);
  });

  it("is nothing either when a report of an earlier stretch tells the Desk of the new one", async () => {
    await asleep(routine());
    await pool().usePool({ unavailable: true, hold: { generation: 2, held: false } });
    const before = (await reports()).length;
    await tick(DUE - T0);
    expect((await reports()).slice(before).map((r) => r.generation)).toEqual([1]);
    expect(await rows("SELECT generation FROM projects")).toEqual([{ generation: 2 }]);
    await waking(2);
    await tick(15_000);
    expect((await reports()).slice(before).map((r) => r.generation)).toEqual([1]);
    await back();
    expect((await reports()).at(-1)).toMatchObject({ generation: 2, busy: ["box", "turn"] });
  });

  it("is that the box takes its settings while work waits for that, and only then", async () => {
    await asleep(routine());
    await owner({ op: "put", item: { kind: "memory", key: "tea", body: { title: "Tea", text: "Green" } } });
    await tick(DUE - T0);
    const box = await back();
    await box.send({ t: "busy", why: [] });
    expect(box.turns()).toEqual([]);
    expect(await busy()).toEqual(["settings"]);
    await synced(box);
    expect(await busy()).toEqual(["turn"]);
    await box.durable({ t: "finished", turn: box.turns()[0]!.turn, outcome: { kind: "done" }, reply: "Done.", usage: null, at: now() });
    expect(await busy()).toEqual([]);
    await owner({ op: "put", item: { kind: "memory", key: "tea", body: { title: "Tea", text: "Black" } } });
    expect(await busy()).toEqual([]);
  });
});

describe("a box that is gone in the middle of a turn", () => {
  async function gone(): Promise<void> {
    const box = await idle(routine());
    await tick(DUE - T0);
    await box.durable({ t: "started", turn: box.turns()[0]!.turn, session: box.turns()[0]!.session.id, at: now() });
    expect(await busy()).toEqual(["turn"]);
    await box.leave(1011, "gone");
  }

  it("works on for all the Desk knows, then no more at the account's cost, and in the end sleeps", async () => {
    await gone();
    await pass(55_000);
    expect(await busy()).toEqual(["turn"]);
    await pass(5_000);
    expect(await rows("SELECT told FROM projects")).toEqual([{ told: "unreachable" }]);
    expect(await busy()).toEqual(["lost"]);
    expect(await runInDurableObject(desk(env), (instance) => instance.confirmIdle("brew-site", 1))).toBe("busy");
    await tick(8 * MINUTE + 55_000);
    expect(await busy()).toEqual(["lost"]);
    await tick(5_000);
    expect(await busy()).toEqual([]);
    expect(await runInDurableObject(desk(env), (instance) => instance.confirmIdle("brew-site", 1))).toBe("fenced");
  });

  it("counts as work again once it is back", async () => {
    await gone();
    await pass(MINUTE);
    expect(await busy()).toEqual(["lost"]);
    const box = await Box.connect("bot-brew", { caps: CAPS });
    await box.send({ t: "busy", why: ["session"] });
    expect(await busy()).toEqual(["session", "turn"]);
  });

  it("is tried less and less often, whatever else comes due, and as often as at first for a person", async () => {
    await gone();
    await pass(2 * MINUTE);
    const first = (await wakes()).length;
    expect(first).toBe(3);
    const at: number[] = [];
    for (let minute = 5; minute <= 24 * 60; minute += 5) {
      const before = (await wakes()).length;
      await tick(5 * MINUTE);
      for (let n = (await wakes()).length - before; n > 0; n--) at.push(Math.round(minute / 60));
    }
    expect(at).toEqual([1, 3, 7, 15]);
    await (await device()).send({ t: "send", bot: "brew-site", clientId: "hi", text: "Are you there?" });
    expect(await wakes()).toHaveLength(first + 5);
    await tick(15_000);
    expect(await wakes()).toHaveLength(first + 6);
  }, 60_000);
});
