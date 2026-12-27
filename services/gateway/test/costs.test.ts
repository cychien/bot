// What a bot's machine costs, as its account's Ledger keeps it beside the compute time the account is charged.
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { monthNamed } from "../src/costs";
import { accountId } from "../src/identity";
import { ledger } from "../src/ledger";
import type { MinuteCost } from "../src/machine";
import { type BotCost, HOUR_USD, monthOf, paidShare } from "../src/meter";

const S = 1_000;
const M = 60 * S;
const H = 60 * M;
const LEE = accountId("aeeeeeeeeeeeeeee");
const TEN = Date.UTC(2026, 11, 20, 10);
const book = () => ledger(env, LEE);

/** A machine that runs costs a cent a minute, and one that sleeps a hundredth of that. */
const awake = (at: number): MinuteCost => ({ at, cpu: 0.002, memory: 0.007, disk: 0.001 });
const asleep = (at: number): MinuteCost => ({ at, cpu: 0, memory: 0, disk: 0.0001 });
const minutes = (from: number, count: number, cost: (at: number) => MinuteCost) => Array.from({ length: count }, (_, i) => cost(from + i * M));
const close = (cost: Partial<BotCost>) => Object.fromEntries(Object.entries(cost).map(([k, v]) => [k, typeof v === "number" ? expect.closeTo(v, 6) : v]));

beforeEach(async () => {
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  await runInDurableObject(book(), async (_, state) => {
    for (const table of ["awake", "work", "permits", "programs", "periods", "spans", "costs"]) state.storage.sql.exec(`DELETE FROM ${table}`);
    await state.storage.deleteAlarm();
  });
});

describe("the part of a minute that counts toward an account", () => {
  const span = (from: number, to: number) => ({ start: TEN + from * S, end: TEN + to * S });

  it("is the time it pays for, of the time the machine was up", () => {
    expect(paidShare(TEN, [span(-30, 90)], [span(-30, 90)])).toBe(1);
    expect(paidShare(TEN, [span(30, 60)], [span(20, 90)])).toBe(0.75);
    expect(paidShare(TEN, [span(0, 10), span(20, 30)], [span(0, 40)])).toBe(0.5);
  });

  it("is nothing while the machine sleeps or runs for Bucky, and never more than the whole", () => {
    expect(paidShare(TEN, [], [])).toBe(0);
    expect(paidShare(TEN, [], [span(0, 60)])).toBe(0);
    expect(paidShare(TEN, [span(60, 120)], [span(0, 120)])).toBe(0);
    expect(paidShare(TEN, [span(0, 60)], [span(10, 40)])).toBe(1);
  });
});

describe("an account's machine costs", () => {
  it("count what its paid time cost, and keep apart what sleep and Bucky's own time cost", async () => {
    await book().observed("garden", 1, TEN, TEN + 30 * M);
    await book().recordWork({ bot: "garden", generation: 1, seq: 1, fromMs: TEN, toMs: TEN + 20 * M });
    await book().recordCosts(TEN, [{ bot: "garden", upSince: null, minutes: [...minutes(TEN, 30, awake), ...minutes(TEN + 30 * M, 30, asleep)] }]);
    expect(await book().costs(TEN, TEN + H)).toEqual([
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
    expect((await book().costs(TEN, TEN + H))[0]).toMatchObject(close({ paid: 0.49 + 0.01 * 0.75 }));
    await book().observed("garden", 1, start, TEN + 5 * H);
    await book().recordCosts(TEN, [{ bot: "garden", upSince: start, minutes: minutes(TEN + 10 * M, 50, awake) }]);
    expect((await book().costs(TEN, TEN + H))[0]).toMatchObject(close({ paid: 0.49 + 0.01 * 0.75 }));
  });

  it("add up the machines a bot had in one hour, and take a repeated hour in place of the first", async () => {
    const hour = [{ bot: "fern", upSince: null, minutes: minutes(TEN, 5, awake) }, { bot: "fern", upSince: null, minutes: minutes(TEN + 5 * M, 10, asleep) }];
    await book().recordCosts(TEN, [{ bot: "fern", upSince: null, minutes: minutes(TEN, 60, awake) }]);
    await book().recordCosts(TEN, hour);
    await book().recordCosts(TEN + H, [{ bot: "fern", upSince: null, minutes: minutes(TEN + H, 60, asleep) }]);
    expect(await book().costs(TEN, TEN + H)).toEqual([close({ bot: "fern", cpu: 0.01, memory: 0.035, disk: 0.006, paid: 0, clockMs: 0, costMs: 0 })]);
    expect((await book().costs(TEN, TEN + 2 * H))[0]).toMatchObject(close({ disk: 0.012 }));
    expect(await book().costs(TEN - H, TEN)).toEqual([]);
  });

  it("count a program in the cloud alike by the clock and by cost, and not as time its machine was up", async () => {
    await book().program(LEE, "garden", "isolate", TEN + 40 * M);
    await book().recordCosts(TEN, [{ bot: "garden", upSince: null, minutes: minutes(TEN, 60, asleep) }]);
    expect(await book().costs(TEN, TEN + H)).toEqual([close({ bot: "garden", cpu: 0, memory: 0, disk: 0.006, paid: 0, clockMs: 61 * S, costMs: 61 * S })]);
  });

  it("change neither what the account is charged nor what it may still use", async () => {
    await book().observed("garden", 1, TEN, TEN + 30 * M);
    await book().recordWork({ bot: "garden", generation: 1, seq: 1, fromMs: TEN, toMs: TEN + 20 * M });
    const charged = async () => [await book().permit(LEE, "garden", TEN + 5 * H), await book().meterState(LEE, TEN + 5 * H)];
    const before = await charged();
    await book().recordCosts(TEN, [{ bot: "garden", upSince: null, minutes: minutes(TEN, 60, (at) => ({ ...awake(at), cpu: 100 })) }]);
    expect(await charged()).toEqual(before);
  });
});

describe("the month of the cost page", () => {
  it("is the one asked for, and otherwise the current one", () => {
    expect(monthNamed("2026-11", TEN)).toEqual({ start: Date.UTC(2026, 10, 1), end: Date.UTC(2026, 11, 1) });
    for (const text of [null, "", "2026-13", "2026-1", "november"]) expect(monthNamed(text, TEN)).toEqual(monthOf(TEN));
  });
});
