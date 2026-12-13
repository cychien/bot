import { env, listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desk } from "../src/desk";
import { PHASE } from "../src/phase";
import { Box, type Fake, fakeWorld, reset, rows, settle, tick } from "./harness";

const update = { update_id: 1, message: { message_id: 5, date: 1, chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "hi" } };
const SANDBOX = "cychien/land-sandbox";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("phase 1, as services/phase.json ships", () => {
  it("is phase 1", () => {
    expect(PHASE).toBe(1);
  });

  it("answers Telegram's webhook 200 with an empty body, touches no Desk, and calls nothing", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res = await exports.default.fetch(
      new Request("https://chat.example/telegram/webhook", {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": "hook-secret", "content-type": "application/json" },
        body: JSON.stringify(update),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await listDurableObjectIds(env.DESK)).toEqual([]);
  });

  describe("land work still reaches the Sprite that holds the repository", () => {
    let tg: Fake;

    beforeEach(async () => {
      await reset();
      tg = fakeWorld();
    });

    const lands = (box: Box) => box.received.filter((f) => f.t === "land").length;

    it("a box links, and land work goes to it at once, with no Telegram call and no topic", async () => {
      const box = await Box.connect("bot-brew", { repos: [SANDBOX] });
      await tick(0);
      expect(await rows("SELECT name, topic, repos FROM projects")).toEqual([{ name: "brew-site", topic: null, repos: JSON.stringify([SANDBOX]) }]);
      await desk(env).landWork([SANDBOX]);
      await settle();
      expect(lands(box)).toBe(1);
      await tick(60_000);
      expect(tg.calls).toEqual([]);
    });

    it("an unlinked Sprite's doorbell rings for land work, and its box gets the work on its hello", async () => {
      const box = await Box.connect("bot-brew", { repos: [SANDBOX] });
      box.ws.close(1000, "leaving");
      await tick(0);
      await desk(env).landWork([SANDBOX]);
      await settle();
      expect(tg.rings.map((r) => [r.url, r.auth, r.body])).toEqual([
        ["https://http--brew-site--default--bot-979.sprites.app/doorbell", "Bearer sprites-token", { warm: null }],
      ]);
      const back = await Box.connect("bot-brew", { repos: [SANDBOX] });
      expect(lands(back)).toBe(1);
      expect(tg.calls).toEqual([]);
    });

    it("notices, schedules, and land events stay phase 2's: nothing is stored or painted", async () => {
      const box = await Box.connect("bot-brew", { repos: [SANDBOX] });
      await desk(env).notice({ kind: "ticket", ticket: "t_1", machine: "brew-site", session: null, operation: "dataforseo.keywords", priceUsd: 0.05, detail: "", approveUrl: "https://gw/a" });
      await box.durable({ t: "landed", id: "e-1", pr: "cychien/land-sandbox#12", text: "cychien/land-sandbox#12: CI failed" });
      await tick(60_000);
      await runInDurableObject(desk(env), (_, state) => {
        expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM cards").one().n).toBe(0);
        expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM notes").one().n).toBe(0);
      });
      expect(tg.calls).toEqual([]);
    });
  });
});
