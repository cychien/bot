import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FOUNDER, accountId, type BotId } from "../src/identity";
import { ledger } from "../src/ledger";
import { live, identify, issueBotToken, mintBotToken, parseBotToken, revokeBot, tokenKeys, verifyBotToken } from "../src/tokens";
import { vault } from "../src/vault";

const rpc = exports.GatewayRpc;
const account = accountId("aaaaaaaaaaaaaaaa");
const bot = "engineer" as BotId;
const who = { account, bot };

beforeAll(async () => {
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  await env.DIRECTORY.prepare("INSERT INTO accounts (id,email,name,created_at) VALUES (?, 'test@example.com', 'test', 1)").bind(account).run();
});

it("keeps the founder Ledger and resolves its existing machines and devices", async () => {
  expect(await env.DIRECTORY.prepare("SELECT id, plan FROM accounts WHERE id = 'owner'").first()).toEqual({ id: "owner", plan: "founder" });
  const book = ledger(env);
  expect(book.id.equals(env.LEDGER.idFromName("ledger"))).toBe(true);
  expect(book.id.equals(ledger(env, account).id)).toBe(false);
  const token = await book.createToken("bot-engineer");
  const cookie = await book.createClientSession("phone");
  expect(await rpc.identify(token)).toEqual({ account: "owner", bot: "engineer", legacyMachine: "bot-engineer" });
  expect(await rpc.machineToken(token)).toBe("bot-engineer");
  expect(await rpc.signedIn(cookie)).toEqual({ account: "owner", device: "phone", session: expect.stringMatching(/^s_/) });
  await book.revokeToken("bot-engineer");
  await rpc.clientSignOut(cookie);
  expect(await rpc.identify(token)).toBeNull();
  expect(await rpc.signedIn(cookie)).toBeNull();
});

it("rotates signing keys and rejects malformed, edited and noncanonical tokens", async () => {
  const old = await tokenKeys(env);
  const keys = await tokenKeys({ ...env, TOKEN_KEYS: "next:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA," + env.TOKEN_KEYS });
  const token = await mintBotToken(old, who, 1);
  expect(await verifyBotToken(keys, token)).toEqual({ account: "aaaaaaaaaaaaaaaa", bot: "engineer", epoch: 1, kid: "test" });
  expect(await verifyBotToken(old, await mintBotToken(keys, who, 2))).toBeNull();
  for (const bad of [token + ".x", token.replace(".1.", ".01."), token.replace(".1.", ".0."), token.replace(account, "oops")]) {
    expect(parseBotToken(bad)).toBeNull();
  }
  for (const bad of [token.replace(bot, "other"), token.replace(account, "owner"), token.replace(".1.", ".2.")]) {
    expect(await verifyBotToken(keys, bad)).toBeNull();
  }
});

it("limits concurrent issuance and never resurrects a tombstoned epoch", async () => {
  const [first, second] = await Promise.all(["one", "two"].map((name) => vault(env, account).raiseEpoch(name as BotId, 1)));
  expect([first, second]).toEqual(expect.arrayContaining([{ epoch: 1 }, { error: "bot_limit", message: "This plan allows 1 bot." }]));
  for (const name of ["one", "two"]) await vault(env, account).endBot(name as BotId);
  const initial = await issueBotToken(env, who);
  if ("error" in initial) throw new Error(initial.message);
  expect(await rpc.identify(initial.token)).toEqual({ account: "aaaaaaaaaaaaaaaa", bot: "engineer" });
  expect(await vault(env, FOUNDER).epochs()).toEqual({});
  await revokeBot(env, who);
  expect(await identify(env, initial.token, Date.now())).toBeNull();
  const renewed = await issueBotToken(env, who);
  expect(renewed).toMatchObject({ epoch: 2 });
  expect(await identify(env, initial.token, Date.now())).toBeNull();
});

it("never sends a valid self-routing token or a new session to founder-only endpoints", async () => {
  const issued = await issueBotToken(env, { account: FOUNDER, bot });
  if ("error" in issued) throw new Error(issued.message);
  const { token } = issued;
  expect(await rpc.identify(token)).toEqual({ account: "owner", bot: "engineer" });
  expect(await rpc.machineToken(token)).toBeNull();
  expect(await rpc.clientSession("cs2.owner.test")).toBeNull();
  expect(await rpc.signedIn("cs2.owner.test")).toBeNull();
  for (const path of ["operations", "status", "tickets/t_1", "grants/g_1", "grants/current", "grants", "grants/current/end",
    "github/installation-token", "github/setup-token", "github/deploy-secrets", "github/preview-boot", "sprites/url-auth", "sprites/token",
    "dataforseo/search-volume", "google/gsc-query"]) {
    const method = /^(operations|status|tickets\/t_1|grants\/g_1|grants\/current)$/.test(path) ? "GET" : "POST";
    const response = await exports.default.fetch(new Request("https://gateway.test/v1/" + path, { method, headers: { authorization: "Bearer " + token } }));
    expect(response.status, path).toBe(401);
  }
});

it("shares one cold epoch read and refreshes it after sixty seconds", async () => {
  let reads = 0;
  const cacheEnv = {
    VAULT: { getByName: () => ({ epochs: async () => ({ engineer: ++reads }) }) },
  } as unknown as typeof env;
  const claims = { account: accountId("abbbbbbbbbbbbbbb"), bot, kid: "test", epoch: 1 };
  expect(await Promise.all([live(cacheEnv, claims, 0), live(cacheEnv, claims, 0)])).toEqual([true, true]);
  expect(await live(cacheEnv, claims, 59_999)).toBe(true);
  expect(reads).toBe(1);
  expect(await live(cacheEnv, claims, 60_000)).toBe(false);
  expect(reads).toBe(2);
});

describe("a second account's bots and approvals (A10, A12)", () => {
  const second = accountId("accccccccccccccc");
  const spec = { name: "Garden", job: "", warm: null };
  const machine = (name: string) => ({ provider: "sprites", cell: "org", name, origin: `https://http--${name}--default--org.sprites.app` });

  beforeEach(async () => {
    await env.DIRECTORY.prepare("INSERT OR IGNORE INTO accounts (id, email, name, created_at) VALUES (?, 'b@example.com', 'B', 1)").bind(second).run();
  });

  it("names the Desk's bot on a founder machine's token, even a spare's", async () => {
    const token = await ledger(env).createToken("spare-k3j9qa2b7c", "fern");
    expect(await rpc.identify(token)).toEqual({ account: "owner", bot: "fern", legacyMachine: "spare-k3j9qa2b7c" });
  });

  it("gives another account's machine a token of that account's own, within its plan, and revokes it with the bot", async () => {
    expect(await rpc.botLimit(FOUNDER)).toBe(15);
    expect(await rpc.botLimit(second)).toBe(1);
    expect(await rpc.makeMachine(second, "garden" as BotId, machine("bot-k3j9qa2b7c4d"), spec)).toEqual({ error: "provider", message: "bot-k3j9qa2b7c4d is not this bot's machine." });
    expect(await vault(env, second).epochs()).toEqual({ garden: 1 });
    expect(await rpc.makeMachine(second, "rose" as BotId, machine("bot-m5n6p7q2r3s4"), spec)).toEqual({ error: "bot_limit", message: "This plan allows 1 bot." });
    expect(Object.keys(await vault(env, FOUNDER).epochs())).not.toContain("garden");

    await env.DIRECTORY.prepare("UPDATE accounts SET plan = 'plus' WHERE id = ?").bind(second).run();
    expect(await rpc.botLimit(second)).toBe(15);
    await rpc.makeMachine(second, "rose" as BotId, machine("bot-m5n6p7q2r3s4"), spec);
    expect(await vault(env, second).epochs()).toEqual({ garden: 1, rose: 1 });

    await rpc.deleteBot("bot-k3j9qa2b7c4d", second, "garden" as BotId);
    expect(await vault(env, second).epochs()).toEqual({ rose: 1 });
    expect((await ledger(env).tokens()).map((t) => t.name)).not.toContain("bot-k3j9qa2b7c4d");
  });

  it("lets a device decide only its own account's requests", async () => {
    const ticket = (book: ReturnType<typeof ledger>, id: string) =>
      runInDurableObject(book, (_, state) =>
        void state.storage.sql.exec(
          "INSERT INTO tickets (id, request_hash, token, operation, usd, detail, status, created_at, expires_at, session, bound) VALUES (?, 'h', 'bot-x', 'search-volume', 0.1, '{}', 'pending', 1, ?, NULL, 0)",
          id,
          Date.now() + 3_600_000,
        ),
      );
    await ticket(ledger(env), "t_founders");
    await ticket(ledger(env, second), "t_seconds");
    const told: [string, string][] = [];
    const notices = env as { NOTICES?: unknown };
    const before = notices.NOTICES;
    notices.NOTICES = { notice: async (n: { id: string }, to: string) => void told.push([n.id, to]) };
    const founder = await ledger(env).createClientSession("MacBook");
    const theirs = await ledger(env, second).createClientSession("Pixel", `cs2.${second}.`);
    expect(await rpc.decide(theirs, "t_founders", "approve")).toEqual({ error: "There is no request t_founders." });
    expect(await rpc.decide(founder, "t_seconds", "approve")).toEqual({ error: "There is no request t_seconds." });
    expect(await rpc.decide(theirs, "t_seconds", "approve")).toEqual({ status: "approved" });
    expect(await rpc.decide(founder, "t_founders", "deny")).toEqual({ status: "denied" });
    expect(told).toEqual([["t_seconds", second], ["t_founders", "owner"]]);
    notices.NOTICES = before;
  });
});
