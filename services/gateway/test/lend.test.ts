import { applyD1Migrations, env, reset, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { proposal } from "../src/connectors/recipes";
import { secretsIn } from "../src/connectors/credentials";
import { FOUNDER, type BotId } from "../src/identity";
import { ledger } from "../src/ledger";
import type { RuntimeLeases } from "../src/modelauth";
import { issueBotToken } from "../src/tokens";
import { vault } from "../src/vault";

const rpc = exports.GatewayRpc;
const garden = "garden" as BotId;
const vars = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"];
const recipe = { provider: "env" as const, operations: ["run"], definition: { vars } };
const keys = { AWS_ACCESS_KEY_ID: "AKIAGARDEN", AWS_SECRET_ACCESS_KEY: "roses are/red+violets" };
const notices = env as { NOTICES?: unknown };
let mustAsk = vi.fn<(account: string, bot: string, session: string | null) => Promise<boolean>>();
let owner: string;

const at = (path: string, token: string, headers: Record<string, string> = {}) =>
  exports.default.fetch(new Request("https://gw.example.com" + path, { headers: { authorization: `Bearer ${token}`, ...headers } }));

async function leases(bot: string): Promise<RuntimeLeases> {
  const { token } = await issueBotToken(env, { account: FOUNDER, bot: bot as BotId });
  const answer = await at("/v1/machine/auth", token, { "x-bucky-credentials": "scoped" });
  return ((await answer.json()) as { leases: RuntimeLeases }).leases;
}

async function lent(token: string, id = "aws", session?: string) {
  const answer = await at("/v1/machine/keys/" + id, token, session ? { "x-bot-session": session } : {});
  return { status: answer.status, cache: answer.headers.get("cache-control"), ...((await answer.json()) as object) };
}

beforeEach(async () => {
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  owner = await ledger(env).createClientSession("phone");
  mustAsk = vi.fn(async () => false);
  notices.NOTICES = { mustAsk };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

it("lends a key that is kept for programs to its bot's own computer, and to nothing else", async () => {
  expect(await rpc.editConnector(owner, garden, "aws", { op: "connect", recipe, secret: keys })).toEqual({ ok: true });
  const stored = await runInDurableObject(vault(env, FOUNDER), (_, state) => state.storage.sql.exec("SELECT * FROM connector_access").toArray());
  for (const value of Object.values(keys)) expect(JSON.stringify(stored)).not.toContain(value);

  const own = await leases("garden");
  expect(await lent(own.keys)).toEqual({ status: 200, cache: "no-store", env: keys });
  expect(await lent((await leases("neighbor")).keys)).toEqual({ status: 404, cache: "no-store", error: "No key for programs is named aws. Check list_settings with kind connector." });
  expect((await at("/v1/machine/keys/aws", own.tools)).status).toBe(401);
  expect((await at("/v1/machine/keys/aws", "local")).status).toBe(401);

  const sent = vi.spyOn(globalThis, "fetch");
  expect(await rpc.callConnector(FOUNDER, garden, "aws", "run", {})).toHaveProperty("error");
  expect(await rpc.readConnector(FOUNDER, garden, "aws", "run", {}, recipe)).toHaveProperty("error");
  expect(sent).not.toHaveBeenCalled();

  await rpc.editConnector(owner, garden, "aws", { op: "toggle", enabled: false });
  expect(await lent(own.keys)).toMatchObject({ status: 404, error: "The owner paused aws." });
  await rpc.editConnector(owner, garden, "aws", { op: "toggle", enabled: true });
  expect(await lent(own.keys)).toMatchObject({ status: 200 });
  await rpc.editConnector(owner, garden, "aws", { op: "remove" });
  expect(await lent(own.keys)).toMatchObject({ status: 404 });
});

it("lends no key that belongs to an API connection", async () => {
  await rpc.editConnector(owner, garden, "orders", { op: "connect", recipe: { provider: "api", operations: ["request"], definition: { host: "orders.example.com", auth: "bearer" } }, secret: "only-the-gateway-sends-it" });
  expect(await lent((await leases("garden")).keys, "orders")).toMatchObject({ status: 404 });
});

it("lends nothing to a run that must ask the owner first, or while it cannot tell", async () => {
  await rpc.editConnector(owner, garden, "aws", { op: "connect", recipe, secret: keys });
  const { keys: token } = await leases("garden");
  mustAsk.mockResolvedValue(true);
  expect(await lent(token, "aws", "run-1")).toMatchObject({ status: 403, error: expect.stringMatching(/^Nothing was sent or changed\. Others set this run off/) });
  expect(mustAsk).toHaveBeenLastCalledWith("owner", "garden", "run-1");
  mustAsk.mockRejectedValueOnce(new Error("The RPC receiver does not implement the method"));
  expect(await lent(token)).toMatchObject({ status: 503, error: expect.stringContaining("nothing ran") });
  expect(mustAsk).toHaveBeenLastCalledWith("owner", "garden", null);
  mustAsk.mockResolvedValueOnce(false);
  expect(await lent(token, "aws", "chat-1")).toMatchObject({ status: 200, env: keys });
});

it("replaces one part of a key and keeps the rest", async () => {
  await rpc.editConnector(owner, garden, "aws", { op: "connect", recipe, secret: keys });
  const { keys: token } = await leases("garden");
  expect(await rpc.editConnector(owner, garden, "aws", { op: "connect", recipe, previous: recipe, secret: { AWS_ACCESS_KEY_ID: "AKIANEW" } })).toEqual({ ok: true });
  expect(await lent(token)).toMatchObject({ env: { ...keys, AWS_ACCESS_KEY_ID: "AKIANEW" } });
  const other = { ...recipe, definition: { vars: ["DATABASE_URL"] } };
  expect(await rpc.editConnector(owner, garden, "aws", { op: "connect", recipe: other, previous: recipe, secret: { DATABASE_URL: "postgres://db" } })).toHaveProperty("error");
  expect(await rpc.editConnector(owner, garden, "aws", { op: "connect", recipe: other, secret: "" })).toHaveProperty("error");
});

it("keeps what the bot made for itself, as whole as what the owner enters", async () => {
  expect(await rpc.keepConnector(FOUNDER, garden, "aws", recipe, { AWS_ACCESS_KEY_ID: "AKIAGARDEN" })).toEqual({ error: "Enter the missing credentials." });
  expect(await rpc.keepConnector(FOUNDER, garden, "aws", recipe, { ...keys, AWS_REGION: "us-east-1" })).toHaveProperty("error");
  const { keys: token } = await leases("garden");
  expect(await lent(token)).toMatchObject({ status: 404 });
  expect(await rpc.keepConnector(FOUNDER, garden, "aws", recipe, keys)).toEqual({ ok: true });
  expect(await lent(token)).toMatchObject({ status: 200, env: keys });
});

it("takes the names of environment variables and no values", () => {
  const ask = { id: "aws", provider: "env", reason: "Read the bill", definition: { vars } };
  expect(proposal(ask)).toEqual({ provider: "env", operations: ["run"], reason: "Read the bill", definition: { vars } });
  for (const definition of [undefined, { vars: [] }, { vars: ["aws_key"] }, { vars: ["A=b"] }, { vars: ["KEY", "KEY"] }, { vars: "KEY" }, { vars, host: "aws.amazon.com" }]) {
    expect(proposal({ ...ask, definition })).toBeNull();
  }
});

it("reads the key in a file that the bot wrote", () => {
  const one = { vars: ["SERVICE_ACCOUNT"] };
  expect(secretsIn({ vars }, JSON.stringify(keys))).toEqual(keys);
  expect(secretsIn({ vars }, JSON.stringify({ AWS_ACCESS_KEY_ID: "AKIAGARDEN" }))).toBeNull();
  expect(secretsIn({ vars }, "AKIAGARDEN")).toBeNull();
  expect(secretsIn(one, '{"type":"service_account","private_key":"-----BEGIN"}\n')).toEqual({ SERVICE_ACCOUNT: '{"type":"service_account","private_key":"-----BEGIN"}' });
  expect(secretsIn(one, " \n")).toBeNull();
  expect(secretsIn({ host: "api.example.com", auth: "bearer" }, "cf-token-of-the-garden\n")).toEqual({ token: "cf-token-of-the-garden" });
  expect(secretsIn({ host: "api.example.com", auth: "bearer" }, "two words here")).toBeNull();
});
