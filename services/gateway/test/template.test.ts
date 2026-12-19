// The template Sprite a gateway forks from, when the dev stack's shares production's organization.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { SpriteProvider, isTemplateSprite, templateSprite } from "../src/machines/sprites";

const dev = { BOT_TEMPLATE_SPRITE: "bot-template-dev", BOT_TEMPLATE: "t2" } as Env;

afterEach(() => vi.restoreAllMocks());

describe("the template Sprite", () => {
  it("is bot-template unless the gateway names its own, and neither is ever a bot's", () => {
    expect(templateSprite({} as Env)).toBe("bot-template");
    expect(templateSprite(dev)).toBe("bot-template-dev");
    expect(["bot-template", "bot-template-dev", "bot-garden"].map((name) => isTemplateSprite(dev, name))).toEqual([true, true, false]);
    expect(isTemplateSprite({} as Env, "bot-template-dev")).toBe(false);
  });

  it("is the one a new bot forks from", async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method} ${url.replace("https://api.sprites.dev/v1", "")}${init?.body && url.endsWith("/fork") ? ` ${init.body}` : ""}`);
      if (url.endsWith("/fork")) return new Response(`${JSON.stringify({ type: "complete" })}\n`);
      return calls.filter((c) => c.startsWith("GET /sprites/bot-garden")).length === 1 ? new Response(null, { status: 404 }) : Response.json({ name: "bot-garden", organization: "bot-979" });
    });
    await new SpriteProvider(dev, async () => "token").create("bot-979", "bot-garden");
    expect(calls).toEqual([
      "GET /sprites/bot-garden",
      'POST /sprites/bot-template-dev/fork {"id":"t2","new_sprite_name":"bot-garden","url_settings":{"auth":"sprite"}}',
      "GET /sprites/bot-garden",
    ]);
  });
});
