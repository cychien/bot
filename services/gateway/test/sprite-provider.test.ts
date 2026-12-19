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
});
