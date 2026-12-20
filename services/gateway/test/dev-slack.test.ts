import { env, reset } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { simulateMessage, simulatedSlack } from "../../../scripts/dev/slack";
import { createApp, install, rotate, slackCall } from "../src/connectors/slack";
import type { Env } from "../src/env";
import { ledger } from "../src/ledger";

afterEach(async () => {
  await reset();
});

it("keeps the simulated workspace local and passes through ordinary Slack requests", async () => {
  const call = slackCall(async (input, init) => {
    const response = simulatedSlack(String(input), init);
    if (!response) throw new Error("Would reach Slack");
    return response;
  });
  const tokens = await rotate(call, "xoxe-bucky-local", Date.now());
  if ("error" in tokens) throw new Error(tokens.error);
  const app = await createApp(call, tokens.token, {});
  if ("error" in app) throw new Error(app.error);
  expect(new URL(app.authorizeUrl).origin).toBe(env.GATEWAY_ORIGIN);
  const done = await install(call, app, "local", "unused");
  if ("error" in done) throw new Error(done.error);
  expect(done.team).toBe("Simulated Slack (dev)");
  expect(await call("chat.postMessage", done.botToken, { text: "test" })).toMatchObject({ ok: false });
  expect(await call("apps.manifest.delete", tokens.token, { app_id: app.appId })).toMatchObject({ ok: true });
  await expect(rotate(call, "xoxe-other", Date.now())).rejects.toThrow("Would reach Slack");
  await expect(call("chat.postMessage", "other", {})).rejects.toThrow("Would reach Slack");
});

it("accepts events only from a signed-in local owner for an enabled simulated workspace", async () => {
  const origin = "http://127.0.0.1:5173";
  const token = await ledger(env).createClientSession("browser");
  const trigger = vi.fn(async () => [{ runs: 1 }]);
  const hasSimulatedSlack = vi.fn(async () => false);
  const local = {
    APP_ORIGIN: origin, LEDGER: env.LEDGER, NOTICES: { trigger },
    VAULT: { getByName: () => ({ hasSimulatedSlack }) },
  } as unknown as Env;
  const send = (headers = {}, host = origin) => simulateMessage(new Request(host + "/__dev/slack", {
    method: "POST", headers: { origin, cookie: "__Host-session=" + token, "content-type": "application/json", ...headers },
    body: JSON.stringify({ bot: "garden", channel: "bugs", text: "Hi", user: "Ben", thread: true }),
  }), local);
  expect((await send({ "cf-ray": "tunnel" })).status).toBe(404);
  expect((await send({}, "https://dev.example.com")).status).toBe(404);
  expect((await send({ origin: "https://example.com" })).status).toBe(404);
  expect((await send({ cookie: "" })).status).toBe(401);
  expect((await send()).status).toBe(409);
  expect(trigger).not.toHaveBeenCalled();
  hasSimulatedSlack.mockResolvedValue(true);
  expect(await (await send()).json()).toEqual({ runs: 1 });
  expect(hasSimulatedSlack).toHaveBeenCalledWith("owner", "garden");
  expect(trigger).toHaveBeenCalledWith("owner", [expect.objectContaining({
    kind: "slack.message", bot: "garden", actor: { id: "UBEN", name: "Ben", isOwner: false }, reply: null,
    fields: expect.objectContaining({ channel_name: "bugs", thread: "yes" }),
  })]);
});
