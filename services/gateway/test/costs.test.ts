// What a bot's machine costs, as its account's Ledger keeps it, and the compute time that is.
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { monthNamed } from "../src/costs";
import { accountId } from "../src/identity";
import { ledger } from "../src/ledger";
import type { MinuteCost } from "../src/machine";
import { type BotCost, HOUR_USD, monthOf } from "../src/meter";

const S = 1_000;
const M = 60 * S;
const H = 60 * M;
const LEE = accountId("aeeeeeeeeeeeeeee");
const TEN = Date.UTC(2026, 11, 20, 10);
const book = () => ledger(env, LEE);

/** A machine that runs costs a cent a minute, and one that sleeps a hundredth of that. */
const awake = (at: number): MinuteCost => ({ at, cpu: 0.002, memory: 0.007, disk: 0.001, storedBytes: 2e9 });
const asleep = (at: number): MinuteCost => ({ at, cpu: 0, memory: 0, disk: 0.0001, storedBytes: 1e9 });
const minutes = (from: number, count: number, cost: (at: number) => MinuteCost) => Array.from({ length: count }, (_, i) => cost(from + i * M));
const costs = async (from: number, to: number) => (await book().costs(from, to)).bots;
const close = (cost: Partial<BotCost>) => Object.fromEntries(Object.entries(cost).map(([k, v]) => [k, typeof v === "number" ? expect.closeTo(v, 6) : v]));

beforeEach(async () => {
  vi.useFakeTimers({ now: TEN, toFake: ["Date"] });
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  await runInDurableObject(book(), async (_, state) => {
    for (const table of ["awake", "work", "permits", "programs", "periods", "spans", "costs"]) state.storage.sql.exec(`DELETE FROM ${table}`);
    await state.storage.deleteAlarm();
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("an account's machine costs", () => {
  it("count what its paid time cost, and keep apart what sleep and Bucky's own time cost", async () => {
    await book().observed("garden", 1, TEN, TEN + 30 * M);
    await book().recordWork({ bot: "garden", generation: 1, seq: 1, fromMs: TEN, toMs: TEN + 20 * M });
    await book().recordCosts(TEN, [{ bot: "garden", upSince: null, minutes: [...minutes(TEN, 30, awake), ...minutes(TEN + 30 * M, 30, asleep)] }]);
    expect(await costs(TEN, TEN + H)).toEqual([
      close({ bot: "garden", cpu: 0.06, memory: 0.21, disk: 0.033, paid: 0.2, clockMs: 20 * M, costMs: (0.2 / HOUR_USD) * H }),
    ]);
  });

  it("count a stretch that still runs, and only its share of a minute that it began in", async () => {
    const start = TEN + 10 * M + 20 * S;
    await runInDurableObject(book(), (_, state) => {
      state.storage.sql.exec("INSERT INTO work (bot, generation, seq, from_ms, to_ms) VALUES ('garden', 1, 1, ?, NULL)", start + 10 * S);
      state.storage.sql.exec("INSERT INTO permits (bot, from_ms, until_ms) VALUES ('garden', ?, ?)", start, TEN + 5 * H);
    });
    await book().recordCosts(TEN, [{ bot: "garden", upSince: start, minutes: minutes(TEN + 10 * M, 50, awake) }]);
    expect((await costs(TEN, TEN + H))[0]).toMatchObject(close({ paid: 0.49 + 0.01 * 0.75 }));
    await book().observed("garden", 1, start, TEN + 5 * H);
    await book().recordCosts(TEN, [{ bot: "garden", upSince: start, minutes: minutes(TEN + 10 * M, 50, awake) }]);
    expect((await costs(TEN, TEN + H))[0]).toMatchObject(close({ paid: 0.49 + 0.01 * 0.75 }));
  });

  it("add up the machines a bot had in one hour, and take a repeated hour in place of the first", async () => {
    const hour = [{ bot: "fern", upSince: null, minutes: minutes(TEN, 5, awake) }, { bot: "fern", upSince: null, minutes: minutes(TEN + 5 * M, 10, asleep) }];
    await book().recordCosts(TEN, [{ bot: "fern", upSince: null, minutes: minutes(TEN, 60, awake) }]);
    await book().recordCosts(TEN, hour);
    await book().recordCosts(TEN + H, [{ bot: "fern", upSince: null, minutes: minutes(TEN + H, 60, asleep) }]);
    expect(await costs(TEN, TEN + H)).toEqual([close({ bot: "fern", cpu: 0.01, memory: 0.035, disk: 0.006, paid: 0, clockMs: 0, costMs: 0 })]);
    expect((await costs(TEN, TEN + 2 * H))[0]).toMatchObject(close({ disk: 0.012 }));
    expect(await costs(TEN - H, TEN)).toEqual([]);
  });

  it("count a program in the cloud alike by the clock and by cost, and not as time its machine was up", async () => {
    await book().program(LEE, "garden", "isolate", TEN + 40 * M);
    await book().recordCosts(TEN, [{ bot: "garden", upSince: null, minutes: minutes(TEN, 60, asleep) }]);
    expect(await costs(TEN, TEN + H)).toEqual([close({ bot: "garden", cpu: 0, memory: 0, disk: 0.006, paid: 0, clockMs: 61 * S, costMs: 61 * S })]);
  });

  it("are shown once they are final", async () => {
    await book().recordWork({ bot: "garden", generation: 1, seq: 1, fromMs: TEN, toMs: TEN + H });
    await book().watch(LEE, [{ bot: "garden", upSince: null, minutes: minutes(TEN, 60, awake) }], [], TEN + 2 * H);
    expect(await costs(TEN, TEN + H)).toEqual([close({ bot: "garden", cpu: 0, memory: 0, disk: 0, paid: 0, clockMs: H, costMs: 0 })]);
    await book().recordCosts(TEN, [{ bot: "garden", upSince: null, minutes: minutes(TEN, 60, awake) }]);
    expect(await costs(TEN, TEN + H)).toMatchObject([close({ paid: 0.6 })]);
  });
});

describe("compute time", () => {
  const work = (from: number, to: number | null, bot = "garden", seq = from) => book().recordWork({ bot, generation: 1, seq, fromMs: from, toMs: to });
  const cost = (hour: number, costs: MinuteCost[], bot = "garden") => book().recordCosts(hour, [{ bot, upSince: null, minutes: costs }]);
  const used = async (now: number, created?: Record<string, number>) => {
    const { usedSeconds, runningSeconds, byBot } = await book().meterState(LEE, now, created);
    return { minutes: (usedSeconds + runningSeconds) / 60, byBot };
  };

  it("is what the machine cost while its account pays, at $0.12 an hour, and says what it went to", async () => {
    await book().observed("garden", 1, TEN, TEN + 30 * M);
    await work(TEN, TEN + 20 * M);
    await cost(TEN, [...minutes(TEN, 30, awake), ...minutes(TEN + 30 * M, 30, asleep)]);
    expect(await used(TEN + 5 * H)).toEqual({
      minutes: 100, byBot: [{ bot: "garden", seconds: 6000, onSeconds: 1200, cloudSeconds: 0, parts: { cpu: expect.closeTo(0.2), memory: expect.closeTo(0.7), disk: expect.closeTo(0.1) } }],
    });
  });

  it("goes by the clock until a bot's cost is known, and then by its latest pace", async () => {
    await work(TEN, TEN + 30 * M);
    expect(await used(TEN + H)).toEqual({ minutes: 30, byBot: [{ bot: "garden", seconds: 1800, onSeconds: 1800, cloudSeconds: 0, parts: null }] });
    await book().watch(LEE, [{ bot: "garden", upSince: null, minutes: minutes(TEN, 9, awake) }], [], TEN + 30 * M);
    expect((await used(TEN + H)).minutes).toBe(9 * 5 + 21);
    await book().watch(LEE, [{ bot: "garden", upSince: null, minutes: minutes(TEN, 10, awake) }], [], TEN + 30 * M);
    expect((await used(TEN + H)).minutes).toBe(30 * 5);
    await work(TEN + H, TEN + H + 30 * M);
    await cost(TEN + H, minutes(TEN + H, 20, (at) => ({ ...asleep(at), memory: 0.001, disk: 0 })));
    expect((await used(TEN + 2 * H)).minutes).toBe(10 * 5 + 20 * 0.5 + 20 * 0.5 + 10 * 0.5);
    await work(TEN, TEN + 30 * M, "notes");
    expect((await used(TEN + 2 * H)).byBot).toMatchObject([{ bot: "garden" }, { bot: "notes", seconds: 1800 }]);
  });

  it("of a running bot is what is known and its pace since", async () => {
    await book().permit(LEE, "garden", TEN);
    await work(TEN, null);
    await book().watch(LEE, [{ bot: "garden", upSince: TEN, minutes: minutes(TEN, 10, awake) }], [], TEN + 14 * M);
    expect(await book().meterState(LEE, TEN + 14 * M)).toMatchObject({ usedSeconds: 50 * 60, runningSeconds: 20 * 60, heldSeconds: 25 * 60, byBot: [{ bot: "garden", seconds: 70 * 60, onSeconds: 14 * 60 }] });
  });

  it("changes until an hour's cost is final, and never after", async () => {
    await work(TEN, TEN + H);
    const lately = (count: number) => book().watch(LEE, [{ bot: "garden", upSince: null, minutes: minutes(TEN, count, awake) }], [], TEN + 2 * H);
    await lately(30);
    await lately(60);
    expect((await used(TEN + 2 * H)).minutes).toBe(300);
    await cost(TEN, minutes(TEN, 60, (at) => ({ ...asleep(at), cpu: 0.002, memory: 0.002, disk: 0 })));
    expect((await used(TEN + 4 * H)).minutes).toBe(120);
    await lately(60);
    expect((await used(TEN + 4 * H)).minutes).toBe(120);
  });

  it("splits an hour between two periods by the time in each, losing none of it", async () => {
    const newYear = Date.UTC(2027, 0, 1) + 30 * M;
    await used(newYear - H);
    await runInDurableObject(book(), (_, state) => {
      state.storage.sql.exec("UPDATE periods SET end_ms = ?", newYear);
      state.storage.sql.exec("INSERT INTO periods (plan, start_ms, end_ms, included_ms) VALUES ('plus', ?, ?, ?)", newYear, newYear + 24 * H, H);
      state.storage.sql.exec("INSERT INTO spans (from_ms, plan, period_start) VALUES (?, 'plus', ?)", newYear, newYear);
    });
    await work(newYear - 20 * M, newYear + 10 * M);
    await cost(newYear - 30 * M, [...minutes(newYear - 20 * M, 15, awake), ...minutes(newYear - 5 * M, 15, (at) => ({ ...asleep(at), memory: 0.002, disk: 0 }))]);
    const parts = await runInDurableObject(book(), (instance) => {
      const within = (from: number, to: number) => (instance as unknown as { usedBetween(from: number, to: number, now: number): Map<string, { usedMs: number }> }).usedBetween(from, to, newYear + H).get("garden")!.usedMs / M;
      return [within(newYear - H, newYear), within(newYear, newYear + H), within(newYear - H, newYear + H)];
    });
    expect(parts).toEqual([60, 30, 90].map((n) => expect.closeTo(n, 6)));
  });

  it("keeps an earlier bot of the same name, or a deleted one, apart by its share of the time", async () => {
    await work(TEN, TEN + 10 * M);
    await work(TEN + 20 * M, TEN + 50 * M);
    await work(TEN, TEN + 30 * M, "gone");
    for (const bot of ["garden", "gone"]) await cost(TEN, minutes(TEN, 60, awake), bot);
    expect((await used(TEN + 5 * H, { garden: TEN + 15 * M })).byBot).toMatchObject([{ bot: null, seconds: (50 + 150) * 60 }, { bot: "garden", seconds: 150 * 60 }]);
  });

  it("counts a program in the cloud the same whatever the bot's machine costs", async () => {
    await work(TEN, TEN + 20 * M);
    await cost(TEN, minutes(TEN, 20, awake));
    await book().program(LEE, "garden", "isolate", TEN + 40 * M);
    expect((await used(TEN + H)).byBot).toMatchObject([{ bot: "garden", seconds: 100 * 60 + 61, onSeconds: 1200, cloudSeconds: 61 }]);
  });

  it("lasts a bot that uses it fast for less time by the clock, which its permit goes by", async () => {
    await work(TEN - 10 * H, TEN - 10 * H + 10 * M);
    await cost(TEN - 10 * H, minutes(TEN - 10 * H, 10, awake));
    await work(TEN - 9 * H, TEN - 9 * H + 150 * M);
    expect((await used(TEN)).minutes).toBe(800);
    expect(await book().permit(LEE, "garden", TEN)).toMatchObject({ ok: true, until: TEN + 10 * M });
    expect((await book().meterState(LEE, TEN)).heldSeconds).toBe(50 * 60);
    expect(await book().permit(LEE, "garden", TEN)).toMatchObject({ until: TEN + 10 * M });
    expect(await book().permit(LEE, "notes", TEN)).toMatchObject({ until: TEN + 15 * M });
  });

  it("can run out before a permit does, which the pool then hears", async () => {
    await work(TEN - 14 * H, TEN - 10 * M, "notes");
    expect(await book().permit(LEE, "garden", TEN)).toMatchObject({ ok: true, until: TEN + 15 * M });
    await work(TEN, null);
    const lately = (count: number) => book().watch(LEE, [{ bot: "garden", upSince: TEN, minutes: minutes(TEN, count, awake) }], [], TEN + (count + 4) * M);
    expect((await lately(9)).refusal).toBeNull();
    expect((await lately(10)).refusal).toEqual({ reason: "plan_limit", message: "This month’s 15 compute hours on Free are used up.", resetsAt: monthOf(TEN).end });
    expect(await book().permit(LEE, "notes", TEN + 14 * M)).toMatchObject({ ok: false });
    await env.DIRECTORY.prepare("INSERT OR REPLACE INTO accounts (id, email, name, plan, created_at) VALUES (?, 'lee@example.com', 'Lee', 'founder', 1)").bind(LEE).run();
    expect((await lately(11)).refusal).toBeNull();
    await env.DIRECTORY.prepare("DELETE FROM accounts WHERE id = ?").bind(LEE).run();
  });
});

describe("a bot that works alone", () => {
  const plan = (id: string) => env.DIRECTORY.prepare("INSERT OR REPLACE INTO accounts (id, email, name, plan, created_at) VALUES (?, 'lee@example.com', 'Lee', ?, 1)").bind(LEE, id).run();
  /** What the Ledger says once `count` minutes at five times the usual are known of garden, up since `TEN`. */
  const look = (count: number, since = TEN, limit: { limitMs?: number | null } = {}, cost = awake) =>
    book().watch(LEE, [{ bot: "garden", upSince: TEN, minutes: minutes(TEN, count, cost) }], [{ bot: "garden", since, ...limit }, { bot: "notes", since }], TEN + count * M);

  beforeEach(async () => {
    await plan("plus");
    await book().permit(LEE, "garden", TEN);
    await book().recordWork({ bot: "garden", generation: 1, seq: 1, fromMs: TEN, toMs: null });
    await runInDurableObject(book(), (_, state) => void state.storage.sql.exec("UPDATE permits SET until_ms = ?", TEN + 3 * H));
  });

  it("stops after five compute hours in one go, or as many as its owner said", async () => {
    expect((await look(59)).alone).toEqual([]);
    expect((await look(60)).alone).toEqual([{ bot: "garden", limitMs: 5 * H }]);
    expect((await look(80, TEN + 30 * M)).alone).toEqual([]);
    expect((await look(90, TEN + 30 * M)).alone).toEqual([{ bot: "garden", limitMs: 5 * H }]);
    expect((await look(90, TEN, { limitMs: null })).alone).toEqual([]);
    expect((await look(23, TEN, { limitMs: 2 * H })).alone).toEqual([]);
    expect((await look(24, TEN, { limitMs: 2 * H })).alone).toEqual([{ bot: "garden", limitMs: 2 * H }]);
  });

  it("runs on where time has no limit, unless its owner set one for it", async () => {
    await plan("founder");
    expect((await look(90)).alone).toEqual([]);
    expect((await look(90, TEN, { limitMs: 5 * H })).alone).toEqual([{ bot: "garden", limitMs: 5 * H }]);
    expect((await look(90)).fast).toEqual([]);
  });

  it("uses time fast once each of its last five minutes took three times as long as it lasted", async () => {
    const at = (times: (minute: number) => number) => (from: number): MinuteCost => ({ ...asleep(from), memory: 0.002 * times((from - TEN) / M), disk: 0 });
    const fast = async (count: number, times: (minute: number) => number) => (await look(count, TEN, {}, at(times))).fast;
    expect(await fast(4, () => 6)).toEqual([]);
    expect(await fast(5, () => 3)).toEqual([{ bot: "garden", pace: expect.closeTo(3) }]);
    expect(await fast(9, (minute) => minute - 1)).toEqual([{ bot: "garden", pace: expect.closeTo(5) }]);
    expect(await fast(9, (minute) => (minute === 6 ? 2.9 : 6))).toEqual([]);
    const before = await book().watch(LEE, [{ bot: "garden", upSince: TEN + 6 * M, minutes: minutes(TEN, 10, at(() => 6)) }], [{ bot: "garden", since: TEN }], TEN + 10 * M);
    expect(before.fast).toEqual([]);
  });
});

describe("the disk of a bot's machine", () => {
  it("is as large as it last was", async () => {
    const stored = () => runInDurableObject(book(), (_, state) => state.storage.sql.exec("SELECT hour_ms, bot, stored_bytes FROM costs ORDER BY hour_ms").toArray());
    await book().watch(LEE, [{ bot: "garden", upSince: null, minutes: [asleep(TEN + M), awake(TEN)] }], [], TEN + H);
    expect(await stored()).toEqual([{ hour_ms: TEN, bot: "garden", stored_bytes: 1e9 }]);
    await book().recordCosts(TEN, [{ bot: "garden", upSince: null, minutes: minutes(TEN, 60, awake) }]);
    expect(await stored()).toEqual([{ hour_ms: TEN, bot: "garden", stored_bytes: 2e9 }]);
  });
});

describe("the month of the cost page", () => {
  it("is the one asked for, and otherwise the current one", () => {
    expect(monthNamed("2026-11", TEN)).toEqual({ start: Date.UTC(2026, 10, 1), end: Date.UTC(2026, 11, 1) });
    for (const text of [null, "", "2026-13", "2026-1", "november"]) expect(monthNamed(text, TEN)).toEqual(monthOf(TEN));
  });
});
