import { applyD1Migrations, createExecutionContext, env, reset, waitOnExecutionContext } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseApiPath, parseGitPath } from "../src/gitproxy";
import { FOUNDER, accountId, type BotId } from "../src/identity";
import { ledger } from "../src/ledger";
import { DEFAULT_BOT, parsePasted } from "../src/modelauth";
import { allowed, modelProxy, relayMac, relayRequest, routeOf } from "../src/modelproxy";
import { kek, seal, unseal } from "../src/seal";
import { issueBotToken, machineCaller, placeholder, presentedToken } from "../src/tokens";
import { sha256 } from "../src/util";
import { vault } from "../src/vault";

const ORIGIN = "https://gw.example.com";
const account = accountId("abbbbbbbbbbbbbbb");
const CLAUDE = "sk-ant-oat01-" + "c".repeat(40);
const ANTHROPIC = "sk-ant-api03-" + "k".repeat(40);
const OPENAI = "sk-proj-" + "o".repeat(40);
const realFetch = globalThis.fetch;

type Sent = { url: string; method: string; headers: Record<string, string>; body: string };
let sent: Sent[] = [];
let answer: (sent: Sent) => Response;

const rpc = exports.GatewayRpc;

function gateway(path: string, init: RequestInit = {}) {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
}

function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${part({ alg: "none" })}.${part(claims)}.sig`;
}

async function bot(name: string, of = account): Promise<string> {
  const issued = await issueBotToken(env, { account: of, bot: name as BotId });
  if ("error" in issued) throw new Error(issued.message);
  return issued.token;
}

async function message(token: string, headers: Record<string, string> = {}) {
  return gateway("/model/anthropic/v1/messages?beta=true", {
    method: "POST",
    headers: { authorization: `Bearer ${placeholder("anthropic-subscription", token)}`, "content-type": "application/json", "anthropic-beta": "claude-code-20250219,oauth-2025-04-20", cookie: "a=b", "x-forwarded-for": "1.2.3.4", ...headers },
    body: JSON.stringify({ model: "claude-haiku", messages: [{ role: "user", content: "hi" }] }),
  });
}

beforeEach(async () => {
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  await env.DIRECTORY.prepare("INSERT OR IGNORE INTO accounts (id,email,name,plan,created_at) VALUES (?, 'b@example.com', 'b', 'plus', 1)").bind(account).run();
  sent = [];
  answer = () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    if (!/^https:\/\/(api\.anthropic\.com|api\.openai\.com|chatgpt\.com|auth\.openai\.com|relay\.example\.com|github\.com|api\.github\.com)\//.test(request.url)) return realFetch(input, init);
    const one: Sent = { url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body: request.body ? await request.text() : "" };
    sent.push(one);
    return answer(one);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  (env as { EGRESS_RELAY_URL?: string }).EGRESS_RELAY_URL = "";
  (env as { EGRESS_RELAY_SECRET?: string }).EGRESS_RELAY_SECRET = "";
  await reset();
});

describe("sealing", () => {
  it("opens only where it was sealed", async () => {
    const key = await kek(env);
    const sealed = await seal(key, "owner:model_logins:ml_1", "secret value");
    expect(sealed).not.toContain("secret");
    expect(await unseal(key, "owner:model_logins:ml_1", sealed)).toBe("secret value");
    await expect(unseal(key, "abbbbbbbbbbbbbbb:model_logins:ml_1", sealed)).rejects.toThrow("does not open here");
    await expect(unseal(key, "owner:model_logins:ml_2", sealed)).rejects.toThrow("does not open here");
  });
});

describe("pasted sign-ins", () => {
  it("tells a claude.ai token from an API key and refuses anything else", () => {
    expect(parsePasted("anthropic", ` ${CLAUDE}\n`)).toEqual({ provider: "anthropic", kind: "subscription", token: CLAUDE });
    expect(parsePasted("anthropic", ANTHROPIC)).toEqual({ provider: "anthropic", kind: "api-key", key: ANTHROPIC });
    expect(parsePasted("openai", OPENAI)).toEqual({ provider: "openai", kind: "api-key", key: OPENAI });
    expect(parsePasted("anthropic", OPENAI)).toEqual({ error: expect.stringContaining("not an Anthropic API key") });
    expect(parsePasted("openai", ANTHROPIC)).toEqual({ error: expect.stringContaining("not an OpenAI API key") });
  });

  it("unwraps a placeholder from every place a harness or git puts a credential", () => {
    const at = (headers: Record<string, string>) => presentedToken(new Request("https://x/", { headers }));
    expect(at({ authorization: `Bearer ${placeholder("anthropic-subscription", "bk1.t")}` })).toBe("bk1.t");
    expect(at({ "x-api-key": placeholder("anthropic-key", "bk1.t") })).toBe("bk1.t");
    expect(at({ authorization: `Bearer ${placeholder("openai-key", "sg_t")}` })).toBe("sg_t");
    expect(at({ authorization: `Basic ${btoa("x:sg_t")}` })).toBe("sg_t");
    expect(at({})).toBeNull();
  });
});

describe("the Vault's model sign-ins", () => {
  it("makes the first login of a provider the default, lets a bot pick its own, and falls back when one is removed", async () => {
    const box = vault(env, account);
    const first = await box.putModelLogin(account, { provider: "anthropic", kind: "subscription", token: CLAUDE }, "Claude subscription");
    const second = await box.putModelLogin(account, { provider: "anthropic", kind: "api-key", key: ANTHROPIC }, "Anthropic API key …kkkk");
    expect(await box.modelSettings()).toEqual({
      logins: [expect.objectContaining({ id: first.id, kind: "subscription", state: "ok" }), expect.objectContaining({ id: second.id, kind: "api-key" })],
      defaults: { anthropic: first.id },
      bots: {},
    });
    expect(await box.useModelLogin("writer" as BotId, "anthropic", second.id)).toEqual({ ok: true });
    expect(await box.useModelLogin("writer" as BotId, "openai", second.id)).toEqual({ error: "That sign-in is not for openai." });
    expect(await box.machineLogins(account, "writer" as BotId)).toEqual({ anthropic: "api-key" });
    expect(await box.machineLogins(account, "other" as BotId)).toEqual({ anthropic: "subscription" });
    expect(await box.removeModelLogin(first.id)).toBe(true);
    expect((await box.modelSettings()).defaults).toEqual({ anthropic: second.id });
    expect(await box.useModelLogin(DEFAULT_BOT, "anthropic", null)).toEqual({ error: expect.stringContaining("default") });
    const raw = await env.VAULT.getByName(account).modelSettings();
    expect(JSON.stringify(raw)).not.toContain(ANTHROPIC);
  });

  it("lends only to a live epoch, and says when there is nothing to lend", async () => {
    const token = await bot("lender");
    const epoch = Number(token.split(".")[4]);
    const box = vault(env, account);
    expect(await box.lendModel(account, "lender" as BotId, epoch, "anthropic")).toEqual({ refused: "none", message: expect.stringContaining("No Claude sign-in") });
    await box.putModelLogin(account, { provider: "anthropic", kind: "api-key", key: ANTHROPIC }, "key");
    expect(await box.lendModel(account, "lender" as BotId, epoch, "anthropic")).toMatchObject({ value: { kind: "api-key", key: ANTHROPIC }, state: "ok" });
    expect(await box.lendModel(account, "lender" as BotId, epoch - 1, "anthropic")).toEqual({ refused: "stale", message: expect.any(String) });
    await box.endBot("lender" as BotId);
    expect(await box.lendModel(account, "lender" as BotId, epoch, "anthropic")).toMatchObject({ refused: "stale" });
  });

  it("refreshes a ChatGPT sign-in before it expires, once for concurrent asks, and stores the rotated token", async () => {
    const token = await bot("codexer");
    const epoch = Number(token.split(".")[4]);
    const box = vault(env, account);
    const soon = Math.floor(Date.now() / 1000) + 60;
    const later = Math.floor(Date.now() / 1000) + 3600;
    await box.putModelLogin(account, { provider: "openai", kind: "subscription", accessToken: jwt({ exp: soon }), refreshToken: "rt-1", accountId: "acct-1", expiresAt: soon * 1000 }, "ChatGPT");
    answer = (one) => {
      expect(JSON.parse(one.body)).toMatchObject({ grant_type: "refresh_token", refresh_token: "rt-1" });
      return Response.json({ access_token: jwt({ exp: later }), refresh_token: "rt-2" });
    };
    const [a, b] = await Promise.all([1, 2].map(() => box.lendModel(account, "codexer" as BotId, epoch, "openai")));
    expect(sent.map((s) => s.url)).toEqual(["https://auth.openai.com/oauth/token"]);
    for (const lent of [a, b]) expect(lent).toMatchObject({ value: { accountId: "acct-1", refreshToken: "rt-2", expiresAt: later * 1000 } });
    expect(await box.lendModel(account, "codexer" as BotId, epoch, "openai")).toMatchObject({ value: { refreshToken: "rt-2" } });
    expect(sent).toHaveLength(1);
  });

  it("signs in to ChatGPT with a device code: start, waiting, then the new login", async () => {
    const box = vault(env, account);
    const later = Math.floor(Date.now() / 1000) + 3600;
    const idToken = jwt({ email: "b@example.com", "https://api.openai.com/auth": { chatgpt_account_id: "acct-9" } });
    let approved = false;
    answer = (one) => {
      if (one.url.endsWith("/deviceauth/usercode")) return Response.json({ device_auth_id: "deviceauth_1", user_code: "ABCD-1234", interval: "5" });
      if (one.url.endsWith("/deviceauth/token")) {
        expect(JSON.parse(one.body)).toEqual({ device_auth_id: "deviceauth_1", user_code: "ABCD-1234" });
        return approved
          ? Response.json({ authorization_code: "code-1", code_verifier: "verifier-1" })
          : Response.json({ error: { code: "deviceauth_authorization_pending" } }, { status: 403 });
      }
      expect(new URLSearchParams(one.body).get("code_verifier")).toBe("verifier-1");
      return Response.json({ access_token: jwt({ exp: later }), refresh_token: "rt-9", id_token: idToken });
    };
    const started = await box.chatgptStart(account);
    expect(started).toEqual({ pending: { code: "ABCD-1234", url: "https://auth.openai.com/codex/device", poll: expect.stringMatching(/^mp_/), interval: 5 } });
    const poll = (started as { pending: { poll: string } }).pending.poll;
    expect(await box.chatgptFinish(account, poll)).toEqual({ waiting: true });
    approved = true;
    expect(await box.chatgptFinish(account, poll)).toMatchObject({ provider: "openai", kind: "subscription", label: "ChatGPT (b@example.com)" });
    expect(await box.chatgptFinish(account, poll)).toEqual({ error: "This sign-in expired. Start again." });
  });
});

describe("the model proxy", () => {
  it("shares a concurrent credential lookup only within the same bot and keeps both upstream requests", async () => {
    const first = await bot("parallel-one");
    const second = await bot("parallel-two");
    const box = vault(env, account);
    await box.putModelLogin(account, { provider: "anthropic", kind: "subscription", token: CLAUDE }, "Claude");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const lendModel = vi.fn(async (...args: Parameters<typeof box.lendModel>) => {
      await gate;
      return box.lendModel(...args);
    });
    const scoped = { ...env, VAULT: { getByName: () => ({ epochs: () => box.epochs(), lendModel }) } } as unknown as typeof env;
    const ctx = createExecutionContext();
    const send = (token: string) => modelProxy(new Request(ORIGIN + "/model/anthropic/v1/messages", {
      method: "POST", body: "{}", headers: { authorization: "Bearer " + placeholder("anthropic-subscription", token) },
    }), scoped, ctx, "anthropic", "/v1/messages");
    const calls = [send(first), send(first), send(second)];
    try {
      await vi.waitFor(() => expect(lendModel).toHaveBeenCalledTimes(2));
    } finally {
      release();
    }
    expect((await Promise.all(calls)).map((r) => r.status)).toEqual([200, 200, 200]);
    expect((await send(first)).status).toBe(200);
    await waitOnExecutionContext(ctx);
    expect(lendModel.mock.calls.map(([, id]) => id).sort()).toEqual(["parallel-one", "parallel-two"]);
    expect(sent).toHaveLength(4);
  });

  it("swaps the placeholder for the subscription token and keeps the machine's own routing headers out", async () => {
    const token = await bot("talker");
    await vault(env, account).putModelLogin(account, { provider: "anthropic", kind: "subscription", token: CLAUDE }, "Claude");
    answer = () => new Response("event: message_start\n\n", { headers: { "content-type": "text/event-stream", "set-cookie": "x=y" } });
    const response = await message(token);
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await response.text()).toBe("event: message_start\n\n");
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(sent[0].headers.authorization).toBe(`Bearer ${CLAUDE}`);
    expect(sent[0].headers["anthropic-beta"]).toBe("claude-code-20250219,oauth-2025-04-20");
    expect(sent[0].headers).not.toHaveProperty("cookie");
    expect(sent[0].headers).not.toHaveProperty("x-forwarded-for");
    expect(sent[0].headers).not.toHaveProperty("x-api-key");
    expect(JSON.parse(sent[0].body)).toMatchObject({ model: "claude-haiku" });
  });

  it("follows a switch to an API key on the next request with nothing to restart", async () => {
    const token = await bot("switcher");
    const box = vault(env, account);
    const sub = await box.putModelLogin(account, { provider: "anthropic", kind: "subscription", token: CLAUDE }, "Claude");
    const key = await box.putModelLogin(account, { provider: "anthropic", kind: "api-key", key: ANTHROPIC }, "key");
    expect((await message(token)).status).toBe(200);
    await box.useModelLogin("switcher" as BotId, "anthropic", key.id);
    await box.removeModelLogin(sub.id);
    vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ["Date"] });
    try {
      expect((await message(token)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
    expect(sent[1].headers["x-api-key"]).toBe(ANTHROPIC);
    expect(sent[1].headers).not.toHaveProperty("authorization");
    expect(sent[1].headers["anthropic-beta"]).toBe("claude-code-20250219");
  });

  it("answers in the provider's own shape when it cannot proxy", async () => {
    const token = await bot("refused");
    const unauthorized = await message("bk1.forged");
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toEqual({ type: "error", error: { type: "authentication_error", message: expect.stringContaining("not valid") } });
    const none = await message(token);
    expect(none.status).toBe(401);
    expect(((await none.json()) as { error: { message: string } }).error.message).toContain("No Claude sign-in");
    await vault(env, account).putModelLogin(account, { provider: "openai", kind: "api-key", key: OPENAI }, "key");
    const wrongRoute = await gateway("/model/chatgpt/backend-api/codex/models", { headers: { authorization: `Bearer ${placeholder("openai-key", token)}` } });
    expect(wrongRoute.status).toBe(403);
    expect(await wrongRoute.json()).toEqual({ error: { message: expect.stringContaining("an API key"), type: "permission_error", code: null } });
    const notProxied = await gateway("/model/openai/v1/files", { headers: { authorization: `Bearer ${placeholder("openai-key", token)}` } });
    expect(notProxied.status).toBe(404);
    expect(sent).toEqual([]);
  });

  it("says that a provider cannot be reached, and logs why", async () => {
    const token = await bot("cutoff");
    await vault(env, account).putModelLogin(account, { provider: "anthropic", kind: "api-key", key: ANTHROPIC }, "key");
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    answer = () => {
      throw new Error("Network connection lost.");
    };
    const lost = await message(token);
    expect([lost.status, lost.headers.get("retry-after")]).toEqual([502, null]);
    expect(await lost.json()).toEqual({ type: "error", error: { type: "api_error", message: expect.stringContaining("did not answer") } });
    expect(warned.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([{ "event.name": "gateway.model_unreached", route: "anthropic", ms: expect.any(Number), message: "Network connection lost." }]);
  });

  it("never follows a redirect, and marks a login the provider refuses until it works again", async () => {
    const token = await bot("redirected");
    const box = vault(env, account);
    const login = await box.putModelLogin(account, { provider: "anthropic", kind: "subscription", token: CLAUDE }, "Claude");
    answer = () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } });
    expect((await message(token)).status).toBe(502);
    answer = () => Response.json({ type: "error" }, { status: 401 });
    expect((await message(token)).status).toBe(401);
    await vi.waitFor(async () => expect((await box.modelSettings()).logins).toEqual([expect.objectContaining({ id: login.id, state: "expired" })]));
    answer = () => Response.json({});
    expect((await message(token)).status).toBe(200);
    await vi.waitFor(async () => expect((await box.modelSettings()).logins).toEqual([expect.objectContaining({ id: login.id, state: "ok" })]));
  });

  it("sends a ChatGPT sign-in only through the signed egress relay", async () => {
    const token = await bot("relayed");
    const later = Math.floor(Date.now() / 1000) + 3600;
    await vault(env, account).putModelLogin(account, { provider: "openai", kind: "subscription", accessToken: "at-real", refreshToken: "rt", accountId: "acct-7", expiresAt: later * 1000 }, "ChatGPT");
    const ask = () => gateway("/model/chatgpt/backend-api/codex/models?client_version=1", { headers: { authorization: `Bearer ${token}`, "chatgpt-account-id": "forged" } });
    const off = await ask();
    expect(off.status).toBe(503);
    expect(((await off.json()) as { error: { message: string } }).error.message).toBe("ChatGPT sign-in is not available right now.");
    (env as { EGRESS_RELAY_URL?: string }).EGRESS_RELAY_URL = "https://relay.example.com/";
    (env as { EGRESS_RELAY_SECRET?: string }).EGRESS_RELAY_SECRET = "relay-secret";
    expect((await ask()).status).toBe(200);
    expect(sent).toHaveLength(1);
    const { url, headers } = sent[0];
    expect(url).toBe("https://relay.example.com/backend-api/codex/models?client_version=1");
    expect(headers.authorization).toBe("Bearer at-real");
    expect(headers["chatgpt-account-id"]).toBe("acct-7");
    expect(headers["x-relay-id"]).toMatch(/^[a-f0-9-]{36}$/);
    expect(headers["x-relay-mac"]).toBe(await relayMac("relay-secret", headers["x-relay-at"], "GET", "/backend-api/codex/models?client_version=1"));
  });

  it("relays Codex search, native apps and new tool paths without interpreting their payloads", async () => {
    Object.assign(env, { EGRESS_RELAY_URL: "https://relay.example.com", EGRESS_RELAY_SECRET: "relay-secret" });
    const token = await bot("web-search");
    await vault(env, account).putModelLogin(account, { provider: "openai", kind: "subscription", accessToken: "at-real", refreshToken: "rt", accountId: "acct-7", expiresAt: Date.now() + 3_600_000 }, "ChatGPT");
    const path = "/backend-api/codex/alpha/search";
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const body = JSON.stringify({ search_query: [{ q: "新北市永和區氣溫" }] });
    const response = await gateway(`/model/chatgpt${path}`, { method: "POST", headers, body });
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      url: `https://relay.example.com${path}`, method: "POST", body,
      headers: { authorization: "Bearer at-real", "chatgpt-account-id": "acct-7" },
    });
    for (const [method, resource] of [
      ["POST", "ps/mcp"], ["GET", "ps/plugins/installed"], ["GET", "connectors/directory/list"],
      ["GET", "plugins/featured"], ["PATCH", "codex/future/tool?version=2"], ["GET", "wham/usage"],
    ]) {
      const url = "/backend-api/" + resource;
      const payload = method === "GET" ? undefined : '{"method":"tools/list"}';
      const result = await gateway("/model/chatgpt" + url, { method, headers, body: payload });
      expect(result.status).toBe(200);
      expect(sent.at(-1)).toMatchObject({ method, url: "https://relay.example.com" + url, headers: { authorization: "Bearer at-real" } });
      if (payload) expect(sent.at(-1)?.body).toBe(payload);
    }
    expect((await gateway("/model/chatgpt/backend-api/ps/mcp", { method: "POST", body })).status).toBe(401);
    answer = () => Response.json({}, { status: 401 });
    const refused = await gateway("/model/chatgpt/backend-api/ps/mcp", { method: "POST", headers, body });
    expect(refused.status).toBe(401);
    expect(sent).toHaveLength(8);
    expect((await vault(env, account).modelSettings()).logins[0].state).toBe("ok");
  });

  describe("ChatGPT workspace discovery", () => {
    const path = "/model/chatgpt/backend-api/wham/accounts/check?timezone_offset_min=-480";
    const ask = (token: string) => gateway(path, { headers: { authorization: `Bearer ${token}` } });
    async function setup(name: string) {
      Object.assign(env, { EGRESS_RELAY_URL: "https://relay.example.com", EGRESS_RELAY_SECRET: "relay-secret" });
      const token = await bot(name);
      const box = vault(env, account);
      const expiresAt = Date.now() + 86_400_000;
      const login = await box.putModelLogin(account, { provider: "openai", kind: "subscription", accessToken: "rejected", refreshToken: "rt-1", accountId: "acct-7", expiresAt }, "ChatGPT");
      return { token, box, login, fresh: jwt({ exp: Math.floor(expiresAt / 1000) }) };
    }

    it("renews the selected login once on a 401 before expiry and retries only the failed reads", async () => {
      const { box, token, login, fresh } = await setup("workspace");
      const other = await bot("also-workspace");
      await box.markModelLogin(login.id, "expired");
      answer = ({ url, headers }) => {
        if (url.endsWith("/oauth/token")) return Response.json({ access_token: fresh, refresh_token: "rt-2" });
        if (headers.authorization === "Bearer rejected") return Response.json({ error: { code: "token_invalidated" } }, { status: 401 });
        return Response.json({ ok: true });
      };
      const replies = await Promise.all([ask(token), ask(other)]);
      expect(replies.map((r) => r.status)).toEqual([200, 200]);
      expect((await ask(token)).status).toBe(200);
      const renewals = sent.filter((s) => s.url.endsWith("/oauth/token"));
      expect(renewals).toHaveLength(1);
      expect(JSON.parse(renewals[0].body)).toMatchObject({ grant_type: "refresh_token", refresh_token: "rt-1" });
      const retried = sent.filter((s) => s.headers.authorization === "Bearer " + fresh);
      expect(retried).toHaveLength(3);
      for (const { url, headers } of retried) {
        expect(url).toBe("https://relay.example.com" + path.slice("/model/chatgpt".length));
        expect(headers["chatgpt-account-id"]).toBe("acct-7");
      }
      expect((await box.modelSettings()).logins[0].state).toBe("ok");
    });

    it("stops after a revoked refresh token without ever picking a different login", async () => {
      const { token, box, login } = await setup("revoked-login");
      await box.putModelLogin(account, { provider: "openai", kind: "api-key", key: OPENAI }, "Other");
      answer = ({ url }) => url.endsWith("/oauth/token")
        ? Response.json({ error: "invalid_grant" }, { status: 400 })
        : Response.json({}, { status: 401 });
      for (let i = 0; i < 2; i++) {
        const res = await ask(token);
        expect(res.status).toBe(401);
        expect(await res.text()).toContain("Sign in again");
      }
      expect(sent).toHaveLength(2);
      expect(await box.modelSettings()).toMatchObject({ defaults: { openai: login.id }, logins: [{ state: "expired" }, { state: "ok" }] });
    });

    it("does not replay an inference POST or refresh in a loop when even the new token is refused", async () => {
      const { token, fresh } = await setup("no-replay");
      answer = ({ url }) => url.endsWith("/oauth/token")
        ? Response.json({ access_token: fresh, refresh_token: "rt-2" })
        : Response.json({}, { status: 401 });
      const post = await gateway("/model/chatgpt/backend-api/codex/responses", { method: "POST", body: "{}", headers: { authorization: `Bearer ${token}` } });
      expect(post.status).toBe(401);
      expect((await ask(token)).status).toBe(401);
      expect(sent.filter((s) => s.url.endsWith("/codex/responses"))).toHaveLength(1);
      expect(sent.filter((s) => s.url.endsWith("/oauth/token"))).toHaveLength(1);
    });

    it("backs off on a temporary OAuth outage and keeps the selected login", async () => {
      const { token, box, login } = await setup("auth-unavailable");
      answer = ({ url }) => Response.json({}, { status: url.endsWith("/oauth/token") ? 503 : 401 });
      expect((await ask(token)).status).toBe(503);
      expect((await ask(token)).status).toBe(503);
      expect(sent).toHaveLength(2);
      expect(await box.modelSettings()).toMatchObject({ defaults: { openai: login.id }, logins: [{ state: "ok" }] });
    });

    it("does not rotate a different workspace or let a late 401 consume the replacement", async () => {
      const { token, box, login, fresh } = await setup("late-denial");
      answer = ({ url }) => url.endsWith("/oauth/token")
        ? Response.json({ access_token: fresh, refresh_token: "rt-2" })
        : Response.json({}, { status: 401 });
      const rejected = { login: login.id, accessToken: "rejected" };
      const renew = () => box.lendModel(account, "late-denial" as BotId, null, "openai", rejected);
      expect(await renew()).toMatchObject({ value: { accessToken: fresh } });
      expect(await renew()).toMatchObject({ value: { accessToken: fresh } });
      const other = await box.putModelLogin(account, { provider: "openai", kind: "api-key", key: OPENAI }, "Other");
      await box.useModelLogin("late-denial" as BotId, "openai", other.id);
      expect(await renew()).toMatchObject({ refused: "none" });
      expect(sent).toHaveLength(1);
      expect((await ask(token)).status).toBe(403);
    });

    it("distinguishes the relay refusing the gateway from ChatGPT refusing the owner", async () => {
      const { token, box } = await setup("bad-relay");
      answer = () => Response.json({ error: { message: "bad x-relay-mac" } }, { status: 401, headers: { "x-relay-error": "authentication" } });
      expect((await ask(token)).status).toBe(502);
      expect(sent).toHaveLength(1);
      expect((await box.modelSettings()).logins[0].state).toBe("ok");
    });
  });

  it("reports unsupported provider routes without borrowing a login or logging request data", async () => {
    const token = await bot("next-cli");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const response = await gateway("/model/chatgpt/backend-api/new_namespace/private-document?q=secret", {
      headers: { authorization: "Bearer " + token },
    });
    expect(response.status).toBe(404);
    expect(response.headers.get("x-bucky-error")).toBe("unsupported_model_route");
    const log = JSON.stringify(warn.mock.calls);
    expect(log).toContain("gateway.model_route_blocked");
    expect(log).not.toMatch(/new_namespace|private-document|secret|bk1\./);
    expect(sent).toEqual([]);
  });

  it("decides routes, paths and relay signatures by fixed rules", async () => {
    expect(routeOf({ login: "l", provider: "openai", kind: "subscription", accessToken: "a", refreshToken: "r", accountId: "c", expiresAt: 0 })).toBe("chatgpt");
    expect(routeOf({ login: "l", provider: "openai", kind: "api-key", key: "k" })).toBe("openai");
    expect(allowed("anthropic", "POST", "/v1/messages")).toBe(true);
    expect(allowed("anthropic", "POST", "/v1/messages/count_tokens")).toBe(true);
    expect(allowed("anthropic", "HEAD", "/api/hello")).toBe(true);
    expect(allowed("anthropic", "GET", "/api/claude_code/plugins")).toBe(true);
    expect(allowed("anthropic", "GET", "/v1/mcp_servers")).toBe(true);
    expect(allowed("openai", "POST", "/v1/responses/future")).toBe(true);
    expect(allowed("anthropic", "POST", "/v1/organizations/x")).toBe(false);
    expect(allowed("chatgpt", "GET", "/backend-api/codex/responses")).toBe(true);
    expect(allowed("chatgpt", "POST", "/backend-api/ps/mcp")).toBe(true);
    for (const path of ["/backend-api/conversations", "/backend-api/codex/../billing", "/backend-api/ps/%2e%2e/other", "/backend-api/ps/%252e%252e", "/backend-api/codex/%2f", "/backend-api/ps//host", "//other"]) {
      expect(allowed("chatgpt", "POST", path)).toBe(false);
    }
    expect(allowed("openai", "GET", "/v1/organization/admin_api_keys")).toBe(false);
    expect(allowed("openai", "POST", "/v1/realtime/client_secrets")).toBe(false);
    expect(allowed("openai", "GET", "/v1/models/test%3Amodel")).toBe(true);
    expect(allowed("openai", "POST", "/v1/%6frganization/api_keys")).toBe(false);
    expect(allowed("anthropic", "POST", "/api/oauth/token")).toBe(false);
    expect(allowed("chatgpt", "CONNECT", "/backend-api/ps/mcp")).toBe(false);
    const relayed = await relayRequest({ url: "https://relay.example.com", secret: "s" }, new Request("https://chatgpt.com/backend-api/codex/responses?x=1", { method: "POST", body: "{}" }), 1_000);
    expect(relayed.url).toBe("https://relay.example.com/backend-api/codex/responses?x=1");
    expect(relayed.headers.get("x-relay-at")).toBe("1000");
    expect(relayed.headers.get("x-relay-mac")).toBe(await relayMac("s", "1000", "POST", "/backend-api/codex/responses?x=1"));
    expect(relayed.headers.get("x-relay-mac")).not.toBe(await relayMac("s", "1000", "GET", "/backend-api/codex/responses?x=1"));
    expect(relayed.headers.get("fly-prefer-instance-id")).toBeNull();
    const ticket = "148ed193a93189.c2VjcmV0";
    const resumed = await relayRequest({ url: "https://relay.example.com", secret: "s" }, new Request("https://chatgpt.com/backend-api/codex/responses", { headers: { "x-bucky-line": ticket } }), 1_000);
    expect(resumed.headers.get("x-bucky-line")).toBe(ticket);
    expect(resumed.headers.get("fly-prefer-instance-id")).toBe("148ed193a93189");
  });
});

describe("what a machine is given", () => {
  it("keeps public Git direct and delegates model and Git requests without sharing the machine identity", async () => {
    const token = await bot("runtime");
    await vault(env, account).putModelLogin(account, { provider: "anthropic", kind: "subscription", token: CLAUDE }, "Claude");
    const auth = (await (await gateway("/v1/machine/auth", { headers: { authorization: "Bearer " + token, "x-bucky-credentials": "scoped" } })).json()) as {
      leases: { anthropic: string; git: string; tools: string; logs: string; expiresAt: number };
      git: Record<string, string>;
    };
    expect(auth.git.GIT_CONFIG_VALUE_0).toBe("bucky://github.com/");
    expect(JSON.stringify(auth)).not.toContain(token);
    expect(auth.leases.expiresAt).toBeGreaterThan(Date.now());
    expect((await message(auth.leases.anthropic)).status).toBe(200);
    expect((await message(auth.leases.git)).status).toBe(401);
    const headers = { authorization: "Bearer " + auth.leases.anthropic };
    expect((await gateway("/v1/machine/auth", { headers })).status).toBe(401);
    expect((await gateway("/git/o/r.git/info/refs?service=git-upload-pack", { headers })).status).toBe(401);
    expect((await gateway("/git/o/r.git/info/refs?service=git-upload-pack", { headers: { authorization: "Bearer " + auth.leases.git } })).status).toBe(404);
    expect(await rpc.identify(auth.leases.anthropic)).toBeNull();
    expect(await rpc.runtimeIdentity(auth.leases.tools, "tools")).toEqual({ account, bot: "runtime", credential: await sha256(token) });
    expect(await rpc.runtimeIdentity(auth.leases.logs, "tools")).toBeNull();
    expect(await rpc.runtimeIdentity(auth.leases.tools, "logs")).toBeNull();
    expect(await rpc.runtimeIdentity(auth.leases.logs.replace(".logs.", ".tools."), "tools")).toBeNull();
    expect(await machineCaller(env, auth.leases.git, auth.leases.expiresAt, "git")).toBeNull();
    await bot("runtime");
    expect(await rpc.runtimeIdentity(auth.leases.tools, "tools")).toBeNull();
    expect((await message(auth.leases.anthropic)).status).toBe(401);
  });

  it("names the HTTPS origin a tunnel says the machine reached, never a downgrade", async () => {
    const token = await bot("tunneled");
    const reached = async (forwarded: string | null) => {
      const headers: Record<string, string> = { authorization: `Bearer ${token}` };
      if (forwarded) headers["x-forwarded-proto"] = forwarded;
      const answer = (await (await exports.default.fetch(new Request("http://dev-gw.example.com/v1/machine/auth", { headers }))).json()) as { git: Record<string, string> };
      return answer.git.GIT_CONFIG_KEY_0;
    };
    expect(await reached("https")).toBe("url.https://dev-gw.example.com/git/.insteadOf");
    expect(await reached(null)).toBe("url.http://dev-gw.example.com/git/.insteadOf");
    const secure = (await (await gateway("/v1/machine/auth", { headers: { authorization: `Bearer ${token}`, "x-forwarded-proto": "http" } })).json()) as { git: Record<string, string> };
    expect(secure.git.GIT_CONFIG_KEY_0).toBe(`url.${ORIGIN}/git/.insteadOf`);
  });

  it("answers placeholders that carry only the bot token, shaped by the bot's login", async () => {
    const token = await bot("given");
    const auth = () => gateway("/v1/machine/auth", { headers: { authorization: `Bearer ${token}` } });
    expect((await gateway("/v1/machine/auth")).status).toBe(401);
    const before = (await (await auth()).json()) as { claude: unknown; git: Record<string, string> };
    expect(before.claude).toBeNull();
    expect(before.git).toEqual({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: `url.${ORIGIN}/git/.insteadOf`,
      GIT_CONFIG_VALUE_0: "bucky://github.com/",
      GIT_CONFIG_KEY_1: `http.${ORIGIN}/git/.extraHeader`,
      GIT_CONFIG_VALUE_1: `Authorization: Bearer ${token}`,
    });
    await vault(env, account).putModelLogin(account, { provider: "anthropic", kind: "subscription", token: CLAUDE }, "Claude");
    const after = (await (await auth()).json()) as { claude: { env: Record<string, string> } };
    expect(after.claude.env).toEqual({
      ANTHROPIC_BASE_URL: `${ORIGIN}/model/anthropic`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_OAUTH_TOKEN: `sk-ant-oat01-bucky-${token}`,
    });
    expect(JSON.stringify(after)).not.toContain(CLAUDE);
  });

  it("routes Codex on an OpenAI key through the gateway's provider, keyed by the placeholder", async () => {
    const token = await bot("codexkey");
    await vault(env, account).putModelLogin(account, { provider: "openai", kind: "api-key", key: OPENAI }, "OpenAI");
    const auth = (await (await gateway("/v1/machine/auth", { headers: { authorization: `Bearer ${token}` } })).json()) as { codex: unknown };
    expect(auth.codex).toEqual({
      env: { BUCKY_OPENAI_KEY: `sk-bucky-${token}` },
      config: {
        model_provider: '"bucky"',
        "model_providers.bucky.name": '"Bucky"',
        "model_providers.bucky.base_url": `"${ORIGIN}/model/openai/v1"`,
        "model_providers.bucky.env_key": '"BUCKY_OPENAI_KEY"',
        "model_providers.bucky.wire_api": '"responses"',
      },
      chatgpt: null,
    });
    expect(JSON.stringify(auth)).not.toContain(OPENAI);
  });

  it("signs Codex in to ChatGPT with a placeholder login that names the real account and carries only the bot token", async () => {
    const token = await bot("codexchat");
    const real = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "acct-7", chatgpt_plan_type: "pro" } });
    await vault(env, account).putModelLogin(account, { provider: "openai", kind: "subscription", accessToken: real, refreshToken: "rt-real", accountId: "acct-7", expiresAt: Date.now() + 3_600_000 }, "ChatGPT");
    const auth = (await (await gateway("/v1/machine/auth", { headers: { authorization: `Bearer ${token}` } })).json()) as {
      codex: { env: Record<string, string>; config: Record<string, string>; chatgpt: { accessToken: string; accountId: string; planType: string | null } };
    };
    expect(auth.codex.config).toEqual({ chatgpt_base_url: `"${ORIGIN}/model/chatgpt/backend-api/"`, openai_base_url: `"${ORIGIN}/model/chatgpt/backend-api/codex"` });
    expect([auth.codex.chatgpt.accountId, auth.codex.chatgpt.planType]).toEqual(["acct-7", "pro"]);
    const claims = JSON.parse(atob(auth.codex.chatgpt.accessToken.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
    expect(claims["https://api.openai.com/auth"]).toEqual({ chatgpt_account_id: "acct-7", chatgpt_plan_type: "pro" });
    expect(presentedToken(new Request("https://gw/model/chatgpt/x", { headers: { authorization: `Bearer ${auth.codex.chatgpt.accessToken}` } }))).toBe(token);
    expect(JSON.stringify(auth)).not.toContain(real);
    expect(JSON.stringify(auth)).not.toContain("rt-real");
  });

  it("returns only routing metadata for the selected bot login and drops it on a switch to an API key", async () => {
    const box = vault(env, account);
    const bot = "writer" as BotId;
    await box.putModelLogin(account, { provider: "anthropic", kind: "api-key", key: ANTHROPIC }, "Claude");
    await box.putModelLogin(account, { provider: "openai", kind: "subscription", accessToken: jwt({}), refreshToken: "private", accountId: "acct-1", expiresAt: Date.now() + 3600000 }, "ChatGPT");
    const key = await box.putModelLogin(account, { provider: "openai", kind: "api-key", key: OPENAI }, "OpenAI");
    const defaults = { anthropic: "api-key", openai: { kind: "subscription", accountId: "acct-1", planType: null } };
    expect(await box.machineLogins(account, bot)).toEqual(defaults);
    await box.useModelLogin(bot, "openai", key.id);
    expect(await box.machineLogins(account, bot)).toEqual({ anthropic: "api-key", openai: { kind: "api-key" } });
    expect(await box.machineLogins(account, "other" as BotId)).toEqual(defaults);
  });

  it("serves a founder's legacy token too", async () => {
    const token = await ledger(env).createToken("bot-legacy");
    await vault(env, FOUNDER).putModelLogin(FOUNDER, { provider: "anthropic", kind: "api-key", key: ANTHROPIC }, "key");
    const auth = (await (await gateway("/v1/machine/auth", { headers: { authorization: `Bearer ${token}` } })).json()) as { claude: { env: Record<string, string> } };
    expect(auth.claude.env.ANTHROPIC_API_KEY).toBe(`sk-ant-api03-bucky-${token}`);
    const response = await gateway("/model/anthropic/v1/messages", { method: "POST", headers: { "x-api-key": auth.claude.env.ANTHROPIC_API_KEY }, body: "{}" });
    expect(response.status).toBe(200);
    expect(sent[0].headers["x-api-key"]).toBe(ANTHROPIC);
  });
});

describe("the account's sign-ins over RPC", () => {
  it("needs a live session and never answers a secret", async () => {
    const cookie = await ledger(env).createClientSession("phone");
    expect(await rpc.modelSettings("cs_wrong")).toEqual({ error: expect.stringContaining("Sign in again") });
    expect(await rpc.addModelKey(cookie, "anthropic", "nope")).toEqual({ error: expect.stringContaining("not an Anthropic API key") });
    const added = await rpc.addModelKey(cookie, "anthropic", CLAUDE);
    expect(added).toMatchObject({ provider: "anthropic", kind: "subscription", label: "Claude subscription" });
    const settings = await rpc.modelSettings(cookie);
    expect(JSON.stringify(settings)).not.toContain(CLAUDE);
    expect(settings).toMatchObject({ defaults: { anthropic: (added as { id: string }).id } });
    expect(await rpc.useModelLogin(cookie, "engineer", "anthropic", (added as { id: string }).id)).toEqual({ ok: true });
    expect(await rpc.addModelSignIn(cookie, "anthropic", { start: true })).toEqual({ error: expect.stringContaining("setup-token") });
    expect(await rpc.removeModelLogin(cookie, (added as { id: string }).id)).toEqual({ ok: true });
  });
});

describe("the git proxy", () => {
  it("parses only smart-HTTP and repository API paths", () => {
    expect(parseGitPath("GET", "/git/cychien/bot.git/info/refs", "?service=git-upload-pack")).toEqual({ repo: { owner: "cychien", name: "bot" }, service: "git-upload-pack", rest: "info/refs?service=git-upload-pack" });
    expect(parseGitPath("POST", "/git/cychien/bot/git-receive-pack", "")).toEqual({ repo: { owner: "cychien", name: "bot" }, service: "git-receive-pack", rest: "git-receive-pack" });
    expect(parseGitPath("GET", "/git/cychien/bot.git/info/refs", "?service=other")).toBeNull();
    expect(parseGitPath("GET", "/git/cychien/bot.git/git-upload-pack", "")).toBeNull();
    expect(parseGitPath("GET", "/git/cychien/../bot.git/info/refs", "?service=git-upload-pack")).toBeNull();
    expect(parseApiPath("GET", "/github/api/repos/cychien/bot/pulls")).toEqual({ repo: { owner: "cychien", name: "bot" }, need: "read", rest: "/repos/cychien/bot/pulls" });
    expect(parseApiPath("POST", "/github/api/repos/cychien/bot/pulls")).toMatchObject({ need: "write" });
    expect(parseApiPath("GET", "/github/api/user")).toBeNull();
    expect(parseApiPath("GET", "/github/api/repos/cychien/bot/../../user")).toBeNull();
  });

  it("refuses a machine without a token, and a bot whose GitHub connection does not include the repository", async () => {
    const unauth = await gateway("/git/cychien/bot.git/info/refs?service=git-upload-pack");
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toBe('Basic realm="Bucky"');
    const token = await bot("gitter");
    const other = await gateway("/git/cychien/bot.git/info/refs?service=git-upload-pack", { headers: { authorization: `Basic ${btoa(`x:${token}`)}` } });
    expect([other.status, await other.text()]).toEqual([404, "This bot's GitHub connection does not include cychien/bot.\n"]);
    expect(sent).toEqual([]);
  });
});
