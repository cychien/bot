// What the Sprites provider sends: the Workers runtime refuses `redirect: "error"`, so it asks for redirects by hand.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { SpriteProvider } from "../src/machines/sprites";

const ref = { provider: "sprites", cell: "bot-979", name: "bot-garden", origin: "https://bot-garden.sprites.app" };

afterEach(() => vi.restoreAllMocks());

describe("the Sprites provider", () => {
  it("reads a cell with a request the runtime accepts", async () => {
    const requests: Request[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ sprites: [], org: { name: "bot-979", running_limit: 40 } });
    });
    expect(await new SpriteProvider({} as Env, async () => "token").cell("bot-979")).toMatchObject({ runningLimit: 40 });
    expect(requests.map((r) => r.redirect)).toEqual(["manual"]);
  });

  it("never follows a redirect with the cell's token, from the API or a doorbell", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }));
    const provider = new SpriteProvider({} as Env, async () => "token");
    await expect(provider.cell("bot-979")).rejects.toThrow("with a redirect (302)");
    await expect(provider.wake(ref as never, "{}")).rejects.toThrow("with a redirect (302)");
  });

  describe("what machines cost", () => {
    const TEN = Date.UTC(2026, 11, 20, 10);
    const M = 60_000;
    const GIB_HOUR = 1024 ** 3 * 3600;
    const nothing = { cpu_time_sec: 0, reserved_memory_byte_sec: 0, hot_storage_byte_sec: 0, storage_byte_sec: 0, storage_write_requests: 0, suspend_storage_byte_sec: null };
    const row = (name: string, at: number, used: Partial<Record<keyof typeof nothing, number | null>>) => ({ sprite_ref: name, start: new Date(at).toISOString(), ...nothing, ...used });
    /** Answers with `rows` a minute, and refuses more than `limit` rows at once. */
    function fly(rows: (at: number) => ReturnType<typeof row>[], limit = Infinity): URL[] {
      const asked: URL[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = new URL(String(input));
        asked.push(url);
        const [from, to] = ["start", "end"].map((edge) => Date.parse(url.searchParams.get(edge)!)) as [number, number];
        const usage = Array.from({ length: (to - from) / M }, (_, i) => rows(from + i * M)).flat();
        if (usage.length > limit) return Response.json({ error: "usage_query_too_large", message: "Ask for less." }, { status: 400 });
        return Response.json({ start: url.searchParams.get("start"), end: url.searchParams.get("end"), interval: "1m", partial: false, usage });
      });
      return asked;
    }
    const provider = () => new SpriteProvider({} as Env, async () => "token");

    it("are each machine's minutes at Fly's prices, with what Fly could not measure as nothing", async () => {
      const asked = fly((at) => [
        row("default/bot-garden", at, { cpu_time_sec: 3600, reserved_memory_byte_sec: GIB_HOUR, hot_storage_byte_sec: 1000 * GIB_HOUR, storage_byte_sec: 1000 * GIB_HOUR, suspend_storage_byte_sec: 900 * GIB_HOUR, storage_write_requests: 1000 }),
        row("default/bot-fern", at, { cpu_time_sec: null, storage_byte_sec: 1000 * GIB_HOUR }),
        row("default/bot-idle", at, {}),
        row("another-project/bot-garden", at, { cpu_time_sec: 3600 }),
      ]);
      const costs = await provider().costs("bot-979", TEN, TEN + 2 * M);
      expect([...costs.keys()]).toEqual(["bot-garden", "bot-fern"]);
      const near = (usd: number) => expect.closeTo(usd, 9);
      expect(costs.get("bot-garden")).toEqual([TEN, TEN + M].map((at) => ({ at, cpu: near(0.0385), memory: near(0.021875), disk: near(0.683 + 0.027 + 0.005), storedBytes: near(100 * 1024 ** 3 * 60) })));
      expect(costs.get("bot-fern")).toEqual([TEN, TEN + M].map((at) => ({ at, cpu: 0, memory: 0, disk: near(0.027), storedBytes: near(1000 * 1024 ** 3 * 60) })));
      expect(asked.map((url) => [url.pathname, Object.fromEntries(url.searchParams)])).toEqual([
        ["/v1/usage", { group_by: "sprite", interval: "1m", start: "2026-12-20T10:00:00.000Z", end: "2026-12-20T10:02:00.000Z" }],
      ]);
    });

    it("are read in parts when they are too many for one answer, each minute once", async () => {
      const machines = Array.from({ length: 40 }, (_, i) => `default/bot-${i}`);
      const asked = fly((at) => machines.map((name) => row(name, at, { cpu_time_sec: 1 })), 1_000);
      const costs = await provider().costs("bot-979", TEN, TEN + 60 * M);
      expect(costs.size).toBe(40);
      for (const minutes of costs.values()) expect(minutes.map((m) => m.at)).toEqual(Array.from({ length: 60 }, (_, i) => TEN + i * M));
      expect(asked).toHaveLength(7);
    });

    it("fail as a whole when Fly refuses any part, down to a minute that is too large by itself", async () => {
      fly((at) => [row("default/bot-garden", at, {}), row("default/bot-fern", at, {})], 1);
      await expect(provider().costs("bot-979", TEN, TEN + 4 * M)).rejects.toThrow("usage_query_too_large");
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ error: "try again" }, { status: 503 }));
      await expect(provider().costs("bot-979", TEN, TEN + 4 * M)).rejects.toThrow("Sprites answered GET /usage with 503");
    });
  });
});
