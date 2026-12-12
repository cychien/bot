import { env, listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desk } from "../src/desk";
import { PHASE } from "../src/phase";

const update = { update_id: 1, message: { message_id: 5, date: 1, chat: { id: 1001, type: "private" }, from: { id: 1001, is_bot: false }, text: "hi" } };

afterEach(() => vi.restoreAllMocks());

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

  it("refuses a box's connection with 403, even under a good token", async () => {
    const res = await exports.default.fetch(
      new Request("https://chat.example/v1/box/connect", { headers: { upgrade: "websocket", authorization: "Bearer bot-brew" } }),
    );
    expect(res.status).toBe(403);
  });

  it("the Desk refuses a socket, ignores notices, and its alarm sets nothing", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const stub = desk(env);
    const res = await stub.fetch(new Request("https://desk/", { headers: { upgrade: "websocket", "x-sprite": "brew-site" } }));
    expect(res.status).toBe(403);
    await stub.notice({ kind: "ticket", ticket: "t_1", machine: "brew-site", session: null, operation: "dataforseo.keywords", priceUsd: 0.05, detail: "", approveUrl: "https://gw/a" });
    await stub.landWork(["cychien/land-sandbox"]);
    await runInDurableObject(stub, async (instance, state) => {
      await instance.alarm();
      expect(await state.storage.getAlarm()).toBeNull();
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM cards").one().n).toBe(0);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("box sockets that outlived the switch back to phase 1 are closed: one on its hello, which does nothing, the rest by the alarm", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const hello = { t: "hello", v: 1, project: "brew-site", sprite: "brew-site", url: "https://http--brew-site--default--bot-979.sprites.app", hot: [] };
    const closed = await runInDurableObject(desk(env), async (instance, state) => {
      const link = (sprite: string) => {
        const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
        state.acceptWebSocket(server, [sprite]);
        server.serializeAttachment({ sprite, token: `bot-${sprite}`, checkedAt: Date.now() });
        client.accept();
        const close = new Promise<{ code: number; reason: string }>((r) => client.addEventListener("close", (e) => r({ code: e.code, reason: e.reason })));
        return { server, close };
      };
      const talking = link("brew-site");
      const quiet = link("seo");
      await instance.webSocketMessage(talking.server, JSON.stringify(hello));
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM projects").one().n).toBe(0);
      await instance.alarm();
      return Promise.all([talking.close, quiet.close]);
    });
    expect(closed).toEqual([
      { code: 1008, reason: "chat is in phase 1" },
      { code: 1008, reason: "chat is in phase 1" },
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
