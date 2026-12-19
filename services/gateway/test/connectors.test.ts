import { applyD1Migrations, env, reset, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FOUNDER, accountId, type BotId } from "../src/identity";
import { ledger } from "../src/ledger";
import { vault } from "../src/vault";
import { proposal } from "../src/connectors/recipes";

const rpc = exports.GatewayRpc;
const garden = "garden" as BotId;
const ads = "ad-reports";
const secret = "private-token-for-tests";
const recipe = { provider: "meta" as const, operations: ["campaigns"] };
const call = (bot = garden, op = "campaigns", input: Record<string, unknown> = { account: "42" }) => rpc.callConnector(FOUNDER, bot, ads, op, input);
let owner: string;

beforeEach(async () => {
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  owner = await ledger(env).createClientSession("phone");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

it("binds a reviewed operation to one bot in one Vault and sends a credential only to its provider", async () => {
  const grant = { op: "connect" as const, recipe, secret };
  expect(await rpc.editConnector("sg_bad", garden, ads, grant)).toHaveProperty("error");
  expect(await rpc.editConnector(owner, garden, ads, grant)).toEqual({ ok: true });
  const stored = await runInDurableObject(vault(env, FOUNDER), (_, state) => state.storage.sql.exec("SELECT * FROM connector_access").toArray());
  expect(stored).toHaveLength(1);
  expect(JSON.stringify(stored)).not.toContain(secret);
  const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [{ name: "Garden", id: "7", access_token: secret }], paging: { next: "?access_token=" + secret } }));
  expect(await call("other" as BotId)).toHaveProperty("error");
  expect(await rpc.callConnector(accountId("aaaaaaaaaaaaaaaa"), garden, ads, "campaigns", { account: "42" })).toHaveProperty("error");
  expect(await call(garden, "insights")).toHaveProperty("error");
  expect(await call(garden, "campaigns", { account: "../me" })).toHaveProperty("error");
  expect(await call(garden, "campaigns", { account: "42", fields: "access_token" })).toHaveProperty("error");
  expect(sent).not.toHaveBeenCalled();
  expect(await call()).toEqual({ ok: true, text: JSON.stringify({ values: [{ id: "7", name: "Garden" }], more: true }) });
  expect(sent).toHaveBeenCalledWith("https://graph.facebook.com/v25.0/act_42/campaigns?limit=100&fields=id,name,status", expect.objectContaining({ redirect: "error", headers: { authorization: "Bearer " + secret } }));
  await rpc.editConnector(owner, garden, ads, { op: "toggle", enabled: false });
  expect(await call()).toHaveProperty("error");
  expect(sent).toHaveBeenCalledTimes(1);
  await rpc.editConnector(owner, garden, ads, { op: "toggle", enabled: true });
  expect(await call()).toHaveProperty("ok", true);
  sent.mockResolvedValueOnce(Response.json({ data: [{ name: secret }] }));
  expect(await call()).toHaveProperty("error");
  sent.mockResolvedValueOnce(new Response(secret, { status: 401 }));
  expect(JSON.stringify(await call())).not.toContain(secret);
  await rpc.editConnector(owner, garden, ads, { op: "remove" });
  expect(await call()).toHaveProperty("error");
});

it("limits Meta reports to supported date ranges and returns aggregates without paging links", async () => {
  await rpc.editConnector(owner, garden, ads, { op: "connect", recipe: { provider: "meta", operations: ["insights"] }, secret });
  const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [{ spend: "9.00", clicks: "4", token: secret }], paging: { next: secret } }));
  expect(await call(garden, "insights", { account: "42", days: 1 })).toHaveProperty("error");
  const result = await call(garden, "insights", { account: "42", days: 7 });
  expect(result).toEqual({ ok: true, text: JSON.stringify({ values: [{ spend: "9.00", clicks: "4" }], more: true }) });
  expect(sent).toHaveBeenCalledTimes(1);
  expect(sent.mock.calls[0]![0]).toContain("/act_42/insights?");
  expect(sent.mock.calls[0]![0]).toContain("date_preset=last_7d");
});

it("rotates a Stripe key without exposing it and forwards only currency amounts", async () => {
  const balance = { provider: "stripe" as const, operations: ["balance"] };
  const replacement = "restricted-replacement-key";
  for (const key of [secret, replacement]) {
    expect(await rpc.editConnector(owner, garden, "billing", { op: "connect", recipe: balance, secret: key })).toEqual({ ok: true });
  }
  const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ available: [{ amount: 500, currency: "usd", metadata: replacement }], pending: [] }));
  const result = await rpc.callConnector(FOUNDER, garden, "billing", "balance", {});
  expect(result).toEqual({ ok: true, text: JSON.stringify({ values: [{ available: [{ amount: 500, currency: "usd" }], pending: [] }], more: false }) });
  expect(sent).toHaveBeenCalledWith("https://api.stripe.com/v1/balance", expect.objectContaining({ headers: { authorization: "Basic " + btoa(replacement + ":") }, redirect: "error" }));
});

it("rejects unreviewed operations and collisions with built-ins", async () => {
  for (const bad of [{ id: "google" }, { secret }, { provider: ["meta"] }, { provider: "constructor" }, { operations: ["__proto__"] }, { operations: ["delete"] }, { id: "../me" }]) {
    expect(proposal({ id: ads, reason: "Reporting", ...recipe, ...bad })).toBeNull();
  }
  expect(await rpc.editConnector(owner, garden, "github", { op: "connect", recipe, secret })).toHaveProperty("error");
});

it("checks paused built-in connectors before minting or posting", async () => {
  const store = vault(env, FOUNDER);
  for (const id of ["slack", "github", "google"]) expect(await rpc.editConnector(owner, garden, id, { op: "toggle", enabled: false })).toEqual({ ok: true });
  expect(await store.googleAccess(FOUNDER, garden, "gmail")).toEqual({ error: "Google is paused." });
  expect(await store.slackReply(FOUNDER, garden, "ref", "text", null)).toEqual({ error: "Slack is paused." });
  expect(await store.githubScope(garden)).toBeNull();
  await rpc.editConnector(owner, garden, "google", { op: "toggle", enabled: true });
  expect(await store.googleAccess(FOUNDER, garden, "gmail")).toMatchObject({ error: expect.stringContaining("no Google connector") });
});
