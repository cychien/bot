import { env } from "cloudflare:test";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { CallOutcome, MenuEntry } from "../../gateway/src/contract";
import { delivered, INLINE_LIMIT, inputSchema, methodName, providerGlobal, providersOf, type ResultStore, type StoredRef } from "../src/connectors";
import { wrapProgram } from "../src/prelude";
import { CHUNK_CHARS, chunkBounds, RESULTS_TTL_MS, sqlResults } from "../src/results";

function memoryStore(): ResultStore & { puts: string[] } {
  const puts: string[] = [];
  return {
    puts,
    put(text: string): StoredRef {
      puts.push(text);
      return { ref: `r_${puts.length}`, chars: text.length, preview: text.slice(0, 1000) };
    },
    read: () => "",
  };
}

const done = (body: unknown, ok = true, status = 200): CallOutcome => ({
  kind: "done",
  ok,
  status,
  body,
  charge: "c_1",
  via: "free",
  estimateUsd: 0,
  chargedUsd: 0,
});

describe("names", () => {
  it("turns operation names into method names", () => {
    expect(methodName("keyword-ideas")).toBe("keywordIdeas");
    expect(methodName("ads-historical-metrics")).toBe("adsHistoricalMetrics");
    expect(methodName("serp")).toBe("serp");
    expect(methodName("gsc-2-query")).toBe("gsc2Query");
  });

  it("keeps only plain lowercase provider names that are not the sandbox's own", () => {
    expect(providerGlobal("dataforseo")).toBe("dataforseo");
    expect(providerGlobal("google2")).toBe("google2");
    for (const bad of ["", "Google", "2fa", "data-for-seo", "data_for", "codemode", "approvals", "results"]) {
      expect(providerGlobal(bad)).toBeNull();
    }
  });

  it("lists providers once each, in menu order, without unusable ones", () => {
    const entry = (provider: string, name: string): MenuEntry => ({ name, provider, method: "GET", summary: "", pricing: "", params: [] });
    expect(providersOf([entry("google", "a"), entry("dataforseo", "b"), entry("google", "c"), entry("Bad", "d")])).toEqual(["google", "dataforseo"]);
    expect(providersOf([])).toEqual([]);
  });
});

describe("inputSchema", () => {
  it("describes every param by its check, lists the required ones, and allows nothing else", () => {
    const entry: MenuEntry = {
      name: "keyword-ideas",
      provider: "dataforseo",
      method: "POST",
      summary: "Ideas",
      pricing: "0.01 USD",
      params: [
        { name: "keywords", required: true, description: "a list of 1 to 200 keywords" },
        { name: "limit", required: false, description: "an integer from 1 to 1000" },
      ],
    };
    expect(inputSchema(entry)).toEqual({
      type: "object",
      properties: { keywords: { description: "a list of 1 to 200 keywords" }, limit: { description: "an integer from 1 to 1000" } },
      required: ["keywords"],
      additionalProperties: false,
    });
    expect(inputSchema({ ...entry, params: [] })).toEqual({ type: "object", properties: {}, required: [], additionalProperties: false });
  });
});

describe("delivered", () => {
  it("returns a body inline up to INLINE_LIMIT serialized characters and stores one past it", () => {
    const store = memoryStore();
    const atLimit = "x".repeat(INLINE_LIMIT - 2);
    expect(delivered(done(atLimit), store)).toEqual({ done: atLimit });
    expect(store.puts).toEqual([]);
    const over = "x".repeat(INLINE_LIMIT - 1);
    expect(delivered(done(over), store)).toEqual({ stored: { ref: "r_1", chars: INLINE_LIMIT + 1, preview: `"${"x".repeat(999)}` } });
    expect(store.puts).toEqual([JSON.stringify(over)]);
    expect(delivered(done(null), store)).toEqual({ done: null });
  });

  it("turns a provider's error status into a failure with the start of its body", () => {
    const store = memoryStore();
    expect(delivered(done({ error: "quota" }, false, 429), store)).toEqual({ failed: { status: 429, message: 'The provider answered HTTP 429: {"error":"quota"}' } });
    const long = delivered(done("y".repeat(5000), false, 500), store) as { failed: { message: string } };
    expect(long.failed.message).toBe(`The provider answered HTTP 500: "${"y".repeat(999)}`);
    expect(store.puts).toEqual([]);
  });

  it("maps every other outcome to its own variant, keeping the gateway's words", () => {
    const store = memoryStore();
    expect(
      delivered(
        { kind: "held", ticket: "t_1", operation: "serp", priceUsd: 0.002, approveUrl: "https://g/a/t_1", grant: null, message: "Waits." },
        store,
      ),
    ).toEqual({ held: { ticket: "t_1", operation: "serp", priceUsd: 0.002, approveUrl: "https://g/a/t_1", message: "Waits." } });
    expect(delivered({ kind: "denied", ticket: "t_2", operation: "serp", message: "Denied." }, store)).toEqual({ denied: { ticket: "t_2", message: "Denied." } });
    expect(delivered({ kind: "refused", error: "invalid_params", message: "Bad.", problems: ["keyword: a keyword"] }, store)).toEqual({
      refused: { error: "invalid_params", message: "Bad.", problems: ["keyword: a keyword"] },
    });
    expect(delivered({ kind: "uncertain", charge: "c_9", operation: "serp", estimateUsd: 0.002, message: "May have run." }, store)).toEqual({
      uncertain: { charge: "c_9", estimateUsd: 0.002, message: "May have run." },
    });
  });
});

describe("results store", () => {
  it("never splits a surrogate pair between chunks", () => {
    expect(chunkBounds("", 3)).toEqual([]);
    expect(chunkBounds("abcdef", 3)).toEqual([
      [0, 3],
      [3, 6],
    ]);
    expect(chunkBounds("ab😀cd", 3)).toEqual([
      [0, 2],
      [2, 5],
      [5, 6],
    ]);
    expect(chunkBounds("abc😀", 3)).toEqual([
      [0, 3],
      [3, 5],
    ]);
  });

  it("reads back any slice across chunks, clamped to the text and to INLINE_LIMIT", async () => {
    const stub = env.SESSIONS.get(env.SESSIONS.idFromName("results-store"));
    await runInDurableObject(stub, (_, state) => {
      const store = sqlResults(state.storage.sql, () => 10);
      const text = `${"a".repeat(CHUNK_CHARS - 1)}😀${"b".repeat(CHUNK_CHARS)}`;
      const stored = store.put(text);
      expect(stored.chars).toBe(2 * CHUNK_CHARS + 1);
      expect(stored.preview).toBe("a".repeat(1000));
      expect(store.read(stored.ref, CHUNK_CHARS - 2, CHUNK_CHARS + 3)).toBe("a😀bb");
      expect(store.read(stored.ref, 2 * CHUNK_CHARS - 1, 2 * CHUNK_CHARS + 50)).toBe("bb");
      expect(store.read(stored.ref, -5, 2)).toBe("aa");
      expect(store.read(stored.ref, 7, 3)).toBe("");
      expect(store.read(stored.ref, 0, 10 * CHUNK_CHARS)).toHaveLength(INLINE_LIMIT);
      expect(() => store.read("r_missing", 0, 1)).toThrow("No stored result r_missing: it expired or never existed.");
    });
  });

  it("drops results older than RESULTS_TTL_MS when it stores another", async () => {
    const stub = env.SESSIONS.get(env.SESSIONS.idFromName("results-ttl"));
    await runInDurableObject(stub, (_, state) => {
      let now = 0;
      const store = sqlResults(state.storage.sql, () => now);
      const old = store.put("old");
      now = RESULTS_TTL_MS;
      const kept = store.put("kept");
      expect(store.read(old.ref, 0, 3)).toBe("old");
      now = RESULTS_TTL_MS + 1;
      store.put("new");
      expect(() => store.read(old.ref, 0, 3)).toThrow("it expired");
      expect(store.read(kept.ref, 0, 4)).toBe("kept");
    });
  });
});

describe("wrapProgram", () => {
  it("shadows approvals and each provider with the queue-backed wrapper, deterministically", () => {
    const program = wrapProgram("async () => 1 // trailing comment", ["dataforseo", "google"]);
    expect(program).toBe(wrapProgram("async () => 1 // trailing comment", ["dataforseo", "google"]));
    expect(program).toContain('return { dataforseo: hold("dataforseo"), google: hold("google") };');
    expect(program).toContain("})({ approvals, dataforseo, google });");
    expect(program).toContain("return await (async (approvals, __shadow, dataforseo, google) => await (async () => 1 // trailing comment\n  )())(undefined, undefined, __shadow.dataforseo, __shadow.google);");
  });

  it("normalizes statements into a function first", () => {
    expect(wrapProgram("const a = 1;\na + 1", [])).toContain("=> await (async () => {\nconst a = 1;\nreturn (a + 1)\n}\n  )())(undefined, undefined);");
  });
});
