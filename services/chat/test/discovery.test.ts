import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desk } from "../src/desk";
import { ContextIndex, type Embed, workersEmbed } from "../src/discovery";
import { storage } from "../src/storage";
import { reset } from "./harness";

beforeEach(reset);
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const fact = (key: string, content: string) => ({ kind: "memory" as const, key, title: key, content });
const docs = () => [fact("payments", "Euros only"), fact("style", "Reply in Japanese")];
const active = () => true;
const embed: Embed = async texts => texts.map(text => /Euros|貨幣|稀有名詞/.test(text) ? [5, 0] : [0, 3]);

it("ranks by normalized vectors across languages and reuses embeddings through a cold start", async () => {
  await runInDurableObject(desk(env), async (_, ctx) => {
    const run = vi.fn(async (_: string, input: { text: string[] }) => ({ data: await embed(input.text) }));
    const start = () => new ContextIndex(ctx, workersEmbed({ run } as unknown as Ai));
    const search = { query: "用哪種貨幣", limit: 1 };
    const first = await start().search("brew", search, docs, active);
    expect(JSON.parse(first.text)).toMatchObject({ mode: "hybrid", matches: [{ key: "payments" }] });
    expect(run.mock.calls[0]![0]).toBe("@cf/baai/bge-m3");
    expect(run.mock.calls[0]![1].text).toHaveLength(3);
    const second = await start().search("brew", search, docs, active);
    expect(second).toEqual(first);
    expect(run.mock.calls[1]![1].text).toEqual([search.query]);
    const other = await start().search("other", search, () => [], active);
    expect(JSON.parse(other.text).matches).toEqual([]);
  });
});

it("keeps exact keys ahead of a conflicting semantic match and falls back when AI fails", async () => {
  await runInDurableObject(desk(env), async (_, ctx) => {
    const first = await new ContextIndex(ctx, embed).search("brew", { query: "payments" }, docs, active);
    expect(JSON.parse(first.text).matches[0].key).toBe("payments");
    for (const broken of [async () => { throw new Error("offline"); }, async () => [[NaN]]]) {
      const result = await new ContextIndex(ctx, broken).search("brew", { query: "Euros" }, docs, active);
      expect(JSON.parse(result.text)).toMatchObject({ mode: "lexical", matches: [{ key: "payments" }] });
    }
  });
});

it("never returns an invalidated row or overwrites its replacement while embeddings are pending", async () => {
  await runInDurableObject(desk(env), async (_, ctx) => {
    let facts = docs();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const index = new ContextIndex(ctx, async texts => { await wait; return embed(texts); });
    const pending = index.search("brew", { query: "Euros" }, () => facts, active);
    facts = [fact("payments", "Yen")];
    index.invalidate("brew");
    release();
    expect(JSON.parse((await pending).text).matches).toEqual([]);
    expect((await index.search("brew", { query: "Yen" }, () => facts, () => false)).ok).toBe(false);
    expect((await index.search("brew", { query: "Yen" }, () => facts, active)).text).not.toContain("Euros");
  });
});

it("drops record embeddings on a version change and does not mix record text into other searches", async () => {
  await runInDurableObject(desk(env), async (_, ctx) => {
    const save = (value: string, version: string | null, id: string) => storage(ctx.storage.sql, "brew", { op: "put", key: "ledger/1", value, version }, id);
    const index = new ContextIndex(ctx, embed);
    const query = { query: "貨幣", kind: "storage" };
    expect(save("Euros", null, "v1").ok).toBe(true);
    expect((await index.search("brew", query, docs, active)).text).toContain("ledger/1");
    expect((await index.search("brew", { query: "貨幣" }, docs, active)).text).not.toContain("ledger/1");
    expect(save("style", "v1", "v2").ok).toBe(true);
    expect(JSON.parse((await index.search("brew", query, docs, active)).text).matches).toEqual([]);
  });
});

it("searches every chunk immediately and upgrades partial matches as the index fills", async () => {
  await runInDurableObject(desk(env), async (_, ctx) => {
    const all = Array.from({ length: 35 }, (_, i) => fact("entry-" + i, "Report " + i));
    all.push(fact("tail", "x".repeat(3800) + " 稀有名詞"));
    const index = new ContextIndex(ctx, embed);
    const result = await index.search("brew", { query: "稀有名詞" }, () => all, active);
    expect(JSON.parse(result.text)).toMatchObject({ mode: "partial", matches: [{ key: "tail" }] });
    await vi.waitFor(() => {
      expect(ctx.storage.sql.exec("SELECT id FROM context_documents WHERE vector IS NULL").toArray()).toHaveLength(0);
    });
    const full = await index.search("brew", { query: "稀有名詞" }, () => all, active);
    expect(JSON.parse(full.text)).toMatchObject({ mode: "hybrid", matches: [{ key: "tail" }] });
  });
});

it("warms a catalog beyond the first 128 documents before any lookup", async () => {
  await runInDurableObject(desk(env), async (_, ctx) => {
    const index = new ContextIndex(ctx, embed);
    const source = () => [...Array.from({ length: 150 }, (_, i) => fact("entry-" + i, "Report " + i)), fact("last", "Euros")];
    index.warm("brew", source);
    await vi.waitFor(() => {
      expect(ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM context_documents WHERE vector IS NOT NULL").one().n).toBe(151);
    });
    const result = await index.search("brew", { kind: "memory", query: "貨幣" }, source, active);
    expect(JSON.parse(result.text)).toMatchObject({ mode: "hybrid", matches: [{ key: "last" }] });
  });
});

it("reuses the query vector to suggest a manual when a fact is absent from memory", async () => {
  await runInDurableObject(desk(env), async (_, ctx) => {
    const source = () => [
      fact("style", "Reply in Japanese"),
      { kind: "skill" as const, key: "manual", title: "Billing", content: "Euros" },
    ];
    const infer = vi.fn(embed);
    const index = new ContextIndex(ctx, infer);
    await index.search("brew", { query: "manual" }, source, active);
    infer.mockClear();
    const answer = await index.search("brew", { kind: "memory", query: "貨幣" }, source, active);
    expect(infer.mock.calls).toEqual([[["貨幣"]]]);
    expect(JSON.parse(answer.text)).toMatchObject({ matches: [], related: [{ kind: "skill", key: "manual", excerpt: "Euros" }] });
    const isolated = await index.search("brew", { kind: "storage", query: "貨幣" }, source, active);
    expect(isolated.text).not.toContain("manual");
  });
});

it("previews only the highest ranked skill's matching chunk, even when the useful text is in a later file", async () => {
  await runInDurableObject(desk(env), async (_, ctx) => {
    const source = () => [
      { kind: "skill" as const, key: "manual", title: "Billing", content: "Intro ".repeat(235) + "\nfees.md\nEuros" },
      { kind: "skill" as const, key: "other", title: "Billing", content: "Euros only on weekdays" },
    ];
    const index = new ContextIndex(ctx, embed);
    const search = await index.search("brew", { kind: "skill", query: "貨幣" }, source, active);
    expect(JSON.parse(search.text).matches).toEqual([
      { kind: "skill", key: "manual", title: "Billing", excerpt: expect.stringContaining("fees.md\nEuros") },
      { kind: "skill", key: "other", title: "Billing" },
    ]);
  });
});

it("keeps kind filters strict and surfaces alternate workflows on a category miss", async () => {
  await runInDurableObject(desk(env), async (_, ctx) => {
    const source = () => [
      { kind: "skill" as const, key: "dock-tag", title: "Receiving cartons", content: "Warehouse inbound labels" },
      { kind: "memory" as const, key: "private", title: "Internal notes", content: "Warehouse codes" },
    ];
    const index = new ContextIndex(ctx);
    const result = await index.search("brew", { kind: "ability", query: "warehouse" }, source, active);
    expect(JSON.parse(result.text)).toMatchObject({ matches: [], related: [{ kind: "skill", key: "dock-tag" }] });
    expect(result.text).not.toContain("private");
    expect((await index.search("other", { kind: "ability", query: "warehouse" }, () => [], active)).text).not.toContain("dock-tag");
  });
});

const operation = (name: string, summary: string) => ({
  name, summary, provider: "ledger", method: "GET" as const, pricing: "0.01 USD per task",
  params: [{ name: "account", description: "Account number", required: true }],
});

it("searches Gateway by meaning on a cold lookup and resolves either exact identifier without AI", async () => {
  await runInDurableObject(desk(env), async (_, ctx) => {
    const load = async () => [...Array.from({ length: 23 }, (_, i) => operation("item-" + i, "Unrelated")), operation("list-money", "Euros")];
    const infer = vi.fn(embed);
    const index = new ContextIndex(ctx, infer, load);
    const lookup = async (query: string) => JSON.parse((await index.search("brew", { query, kind: "operation" }, docs, active)).text);
    const expected = { kind: "operation", key: "list-money", path: "ledger.listMoney", pricing: "0.01 USD per task", inputSchema: { required: ["account"] } };
    expect(await lookup("貨幣")).toMatchObject({ mode: "hybrid", matches: [expected] });
    expect(infer.mock.calls.map(([batch]) => batch.length)).toEqual([16, 9]);
    for (const query of ["list-money", "ledger.listMoney"]) {
      expect(await lookup(query)).toMatchObject({ mode: "exact", matches: [expected] });
      expect(JSON.parse((await index.listOperations({ key: query }, active)).text)).toMatchObject([expected]);
    }
    expect(infer).toHaveBeenCalledTimes(2);
    const mixed = await index.search("brew", { query: "貨幣", limit: 1 }, docs, active);
    expect(JSON.parse(mixed.text)).toMatchObject({ matches: [{ key: "payments" }], operations: [{ key: "list-money" }] });
    expect(mixed.text).not.toContain("inputSchema");
    const isolated = await index.search("second", { query: "貨幣" }, () => [], active);
    expect(JSON.parse(isolated.text)).toMatchObject({ matches: [], operations: [{ key: "list-money" }] });
  });
});

it("refreshes changed operations and never serves removed methods when the Gateway fails", async () => {
  await runInDurableObject(desk(env), async (_, ctx) => {
    let entries = [operation("old", "Euros")];
    const load = vi.fn(async () => entries);
    const index = new ContextIndex(ctx, undefined, load);
    const find = async (query: string) => index.search("brew", { query, kind: "operation" }, docs, active);
    expect(JSON.parse((await find("Euros")).text)).toMatchObject({ mode: "lexical", matches: [{ key: "old" }] });
    entries = [operation("new", "Yen")];
    expect(JSON.parse((await find("Euros")).text).matches).toEqual([]);
    expect((await index.listOperations({ key: "old" }, active)).ok).toBe(false);
    expect((await find("Yen")).text).toContain("ledger.new");
    load.mockRejectedValue(new Error("offline"));
    expect((await find("new")).ok).toBe(false);
    expect((await index.listOperations({}, active)).ok).toBe(false);
    expect((await index.search("brew", { query: "Euros" }, docs, active)).text).toContain("payments");
  });
});

it("rechecks the active turn after a shared Gateway request", async () => {
  await runInDurableObject(desk(env), async (_, ctx) => {
    const load = vi.fn(async () => [operation("list-money", "Euros")]);
    const index = new ContextIndex(ctx, embed, load);
    let running = true;
    const search = index.search("brew", { query: "list-money", kind: "operation" }, docs, () => running);
    const list = index.listOperations({}, () => running);
    running = false;
    expect((await search).ok).toBe(false);
    expect((await list).ok).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
  });
});

it("keeps the tail of 1,000 skills, 500 connectors and 10,000 operations accessible with AI offline", async () => {
  await runInDurableObject(desk(env), async (_, ctx) => {
    const entries = Array.from({ length: 10000 }, (_, i) => operation("task-" + i, "Report " + i));
    const source = () => [
      ...Array.from({ length: 1000 }, (_, i) => ({ kind: "skill" as const, key: "skill-" + i, title: "Guide", content: "Steps" })),
      ...Array.from({ length: 500 }, (_, i) => ({ kind: "connector" as const, key: "api-" + i, title: "Account", content: "Connected" })),
    ];
    const index = new ContextIndex(ctx, undefined, async () => entries);
    for (const [kind, query, key] of [["skill", "skill-999", "skill-999"], ["connector", "api-499", "api-499"], ["operation", "Report 9999", "task-9999"]]) {
      const result = await index.search("brew", { query, kind, limit: 1 }, source, active);
      expect(JSON.parse(result.text)).toMatchObject({ mode: "lexical", matches: [{ kind, key }] });
      expect(result.text.length).toBeLessThan(800);
    }
    const first = JSON.parse((await index.listOperations({}, active)).text);
    expect(first.items).toHaveLength(25);
    const second = JSON.parse((await index.listOperations({ after: first.next }, active)).text);
    expect(second.items[0].key > first.next).toBe(true);
    const end = JSON.parse((await index.listOperations({ after: "task-9998" }, active)).text);
    expect(end).toMatchObject({ items: [{ key: "task-9999" }], next: null });
  });
});

it("gives a new multi-file manual a turn in the first batch even behind a connector and skill backlog", async () => {
  await runInDurableObject(desk(env), async (_, ctx) => {
    const source = () => [
      ...Array.from({ length: 500 }, (_, i) => ({ kind: "connector" as const, key: "api-" + i, title: "Ledger", content: "API" })),
      ...Array.from({ length: 999 }, (_, i) => ({ kind: "skill" as const, key: "branch-" + i, title: "Guide", content: "Workflow" })),
      { kind: "skill" as const, key: "manual", title: "Billing", content: "Intro ".repeat(235) + "\nfees.md\nEuros" },
    ];
    const infer = vi.fn(embed);
    const index = new ContextIndex(ctx, infer);
    const search = await index.search("brew", { query: "貨幣", limit: 1 }, source, active);
    const batch = infer.mock.calls[0]![0].join("\n");
    expect(batch).toContain("branch-0");
    expect(batch).toContain("api-499");
    expect(batch).toContain("fees.md");
    expect(JSON.parse(search.text)).toMatchObject({ mode: "partial", matches: [{ key: "manual", excerpt: expect.stringContaining("Euros") }] });
  });
});

it("finds a semantic match deep in a ten-thousand-operation menu after incremental backfill", async () => {
  await runInDurableObject(desk(env), async (_, ctx) => {
    const entries = Array.from({ length: 10000 }, (_, i) => operation("task-" + i, i === 5047 ? "Euros" : "Report"));
    const index = new ContextIndex(ctx, embed, async () => entries);
    const total = () => ctx.storage.sql.exec("SELECT COUNT(vector) AS n FROM context_documents WHERE kind = 'operation'").one().n;
    for (let i = 1; i <= 5; i++) {
      index.warm("brew", docs);
      await vi.waitFor(() => expect(total()).toBeGreaterThanOrEqual(Math.min(2048 * i, entries.length)), { timeout: 3000, interval: 25 });
    }
    const result = await index.search("brew", { kind: "operation", query: "貨幣" }, docs, active);
    expect(JSON.parse(result.text)).toMatchObject({ mode: "hybrid", matches: [{ path: "ledger.task5047" }] });
  });
}, 15000);
