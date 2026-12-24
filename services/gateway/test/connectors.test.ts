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

const access = {
  provider: "api" as const, operations: ["request"],
  definition: { host: "orders.example.com", auth: "bearer" as const },
};
const request = (input: Record<string, unknown>) => call(garden, "request", input);

it("uses a single sealed grant for different endpoints, methods and replacement keys", async () => {
  const grant = { op: "connect" as const, recipe: access, secret };
  expect(await rpc.editConnector(owner, garden, ads, grant)).toEqual({ ok: true });
  const stored = await runInDurableObject(vault(env, FOUNDER), (_, state) => state.storage.sql.exec("SELECT * FROM connector_access").toArray());
  expect(JSON.stringify(stored)).not.toContain(secret);
  const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ orders: [{ id: 7, access_token: "another-token", nested: { apiKey: secret, active: true } }] }));
  const input = { method: "GET", path: "/orders", query: { tag: ["a & b", "c"], limit: 2 } };
  expect(await call("neighbor" as BotId, "request", input)).toHaveProperty("error");
  expect(await call(garden, "balance", input)).toHaveProperty("error");
  expect(sent).not.toHaveBeenCalled();
  expect(await request(input)).toEqual({ ok: true, text: JSON.stringify({ status: 200, data: { orders: [{ id: 7, nested: { active: true } }] } }) });
  expect(sent.mock.calls[0]![0]).toBe("https://orders.example.com/orders?tag=a+%26+b&tag=c&limit=2");
  const body = { labels: ["paid"], address: { city: "Taipei" } };
  expect(await request({ method: "PATCH", path: "/v2/orders/7", body })).toHaveProperty("ok", true);
  expect(sent.mock.calls[1]![0]).toBe("https://orders.example.com/v2/orders/7");
  expect(sent.mock.calls[1]![1]).toMatchObject({ method: "PATCH", body: JSON.stringify(body), redirect: "manual" });
  for (const [, init] of sent.mock.calls) expect(new Headers(init!.headers).get("authorization")).toBe("Bearer " + secret);
  await rpc.editConnector(owner, garden, ads, { op: "toggle", enabled: false });
  expect(await request(input)).toHaveProperty("error");
  await rpc.editConnector(owner, garden, ads, { ...grant, secret: "new-test-key" });
  expect(await request(input)).toHaveProperty("error");
  await rpc.editConnector(owner, garden, ads, { op: "toggle", enabled: true });
  sent.mockImplementationOnce(async () => new Response(null, { status: 204 }));
  expect(await request({ method: "DELETE", path: "/orders/7" })).toEqual({ ok: true, text: '{"status":204}' });
  expect(new Headers(sent.mock.calls[2]![1]!.headers).get("authorization")).toBe("Bearer new-test-key");
  await rpc.editConnector(owner, garden, ads, { op: "remove" });
  expect(await request(input)).toHaveProperty("error");
  expect(sent).toHaveBeenCalledTimes(3);
});

it("rejects destination and header overrides, redirects, reflected keys and unsafe results", async () => {
  const definition = { ...access.definition, auth: "x-api-key" as const };
  const ask = { id: ads, reason: "Read orders", provider: "api", definition };
  for (const change of [{ host: "127.0.0.1" }, { host: "api.example.com:443" }, { auth: "query" }, { routes: {} }, { secret }]) {
    expect(proposal({ ...ask, definition: { ...definition, ...change } })).toBeNull();
  }
  expect(proposal({ ...ask, operations: ["anything"] })).toBeNull();
  expect(await rpc.editConnector(owner, garden, ads, { op: "connect", recipe: { ...access, definition }, secret })).toEqual({ ok: true });
  const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ id: 1 }));
  const input = { method: "GET", path: "/orders" };
  for (const change of [
    { host: "other.example.com" }, { url: "https://other.example.com" }, { method: "CONNECT" }, { headers: { host: "elsewhere" } },
    { path: "//other.example.com" }, { path: "https://other.example.com" }, { path: "/\\other.example.com" }, { path: "/a/%2e%2e/b" },
    { path: "/orders?token=a" }, { query: { token: "abc" } }, { query: { a: { b: 1 } } }, { body: {} }, { method: "PUT", body: { huge: "大".repeat(30000) } },
  ]) expect(await request({ ...input, ...change })).toHaveProperty("error");
  expect(sent).not.toHaveBeenCalled();
  for (const response of [
    Response.redirect("https://other.example.com"), new Response(secret, { status: 400 }), Response.json({ nested: [{ value: secret }] }),
    Response.json({ [secret]: 1 }), Response.json({ value: btoa(secret) }), Response.json({ huge: "x".repeat(262144) }),
  ]) {
    sent.mockImplementationOnce(async () => response);
    const result = await request(input);
    expect(result).toHaveProperty("error");
    expect(JSON.stringify(result)).not.toContain(secret);
  }
  expect(sent).toHaveBeenCalledTimes(6);
  for (const [url, init] of sent.mock.calls) {
    expect(url).toBe("https://orders.example.com/orders");
    expect(init!.redirect).toBe("manual");
    expect(new Headers(init!.headers).get("x-api-key")).toBe(secret);
  }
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
  expect(await store.githubScope(FOUNDER, garden, null)).toBeNull();
  await rpc.editConnector(owner, garden, "google", { op: "toggle", enabled: true });
  expect(await store.googleAccess(FOUNDER, garden, "gmail")).toMatchObject({ error: expect.stringContaining("no Google connector") });
});

const search = { method: "GET" as const, path: "/v1/issues", inputs: { page: "number" as const }, rows: "data.items", fields: ["id", "title"] };
const custom = {
  provider: "custom" as const, operations: ["issues"],
  definition: { host: "api.example.com", auth: "bearer" as const, routes: { issues: search } },
};

it("restricts a new API to the approved host, operation, inputs and response fields through revocation", async () => {
  const grant = { op: "connect" as const, recipe: custom, secret };
  const use = () => call(garden, "issues", { page: 1 });
  expect(await rpc.editConnector(owner, garden, ads, grant)).toEqual({ ok: true });
  const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: { items: [{ id: 1, title: "Report", debug: secret }] } }));
  expect(await call("neighbor" as BotId, "issues", { page: 1 })).toHaveProperty("error");
  expect(await call(garden, "write", {})).toHaveProperty("error");
  for (const input of [{}, { page: "1" }, { page: 1, host: "other.example.com" }, { page: 1, method: "POST" }]) {
    expect(await call(garden, "issues", input)).toHaveProperty("error");
  }
  expect(sent).not.toHaveBeenCalled();
  expect(await use()).toEqual({ ok: true, text: JSON.stringify({ values: [{ id: 1, title: "Report" }], more: false }) });
  const [url, init] = sent.mock.calls[0]!;
  expect(url).toBe("https://api.example.com/v1/issues?page=1");
  expect(init).toMatchObject({ method: "GET", redirect: "manual", cache: "no-store" });
  expect(new Headers(init!.headers).get("authorization")).toBe("Bearer " + secret);
  await rpc.editConnector(owner, garden, ads, { op: "toggle", enabled: false });
  expect(await use()).toHaveProperty("error");
  expect(sent).toHaveBeenCalledTimes(1);
  await rpc.editConnector(owner, garden, ads, { op: "toggle", enabled: true });
  expect(await use()).toHaveProperty("ok", true);
  for (const response of [
    () => Response.redirect("https://other.example.com"),
    () => Response.json({ data: { items: [{ title: secret }] } }),
    () => Response.json({ data: { items: [{ title: { nested: secret } }] } }),
    () => Response.json({ data: { items: [{ id: 1 }], unused: "x".repeat(262144) } }),
    () => new Response(secret, { status: 403 }),
  ]) {
    sent.mockImplementationOnce(async () => response());
    const result = await use();
    expect(result).toHaveProperty("error");
    expect(JSON.stringify(result)).not.toContain(secret);
  }
  await rpc.editConnector(owner, garden, ads, { op: "remove" });
  expect(await use()).toHaveProperty("error");
  expect(sent).toHaveBeenCalledTimes(7);
});

it("only POSTs declared typed fields to the exact owner-approved path", async () => {
  const route = { method: "POST" as const, path: "/tickets", inputs: { title: "string" as const }, fields: ["id"] };
  const definition = { host: "support.example.com", auth: "x-api-key" as const, routes: { ticket: route } };
  const recipe = { provider: "custom" as const, operations: ["ticket"], definition };
  expect(await rpc.editConnector(owner, garden, ads, { op: "connect", recipe, secret })).toEqual({ ok: true });
  const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ id: "t1", customer: secret }));
  expect(await rpc.readConnector(FOUNDER, garden, ads, "ticket", { title: "Login" }, recipe)).toHaveProperty("error");
  expect(sent).not.toHaveBeenCalled();
  expect(await call(garden, "ticket", { title: "Login" })).toEqual({ ok: true, text: JSON.stringify({ values: [{ id: "t1" }], more: false }) });
  const [url, init] = sent.mock.calls[0]!;
  expect(url).toBe("https://support.example.com/tickets");
  expect(init).toMatchObject({ method: "POST", body: JSON.stringify({ title: "Login" }) });
  expect(new Headers(init!.headers).get("x-api-key")).toBe(secret);
});

it("rejects private destinations, redirects in paths, credentials, and undeclared routes", async () => {
  const ask = { id: ads, reason: "Get feedback", ...custom };
  expect(proposal(ask)).toEqual({ reason: ask.reason, ...custom });
  for (const host of ["127.0.0.1", "localhost", "private.local", "169.254.169.254", "api.internal", "[::1]", "0x7f000001", "https://other.com", "example.com:8443", "a@other.com", "example.com/path", "fly.io"]) {
    expect(proposal({ ...ask, definition: { ...custom.definition, host } }), host).toBeNull();
  }
  for (const change of [{ path: "//other.com" }, { path: "/v1/../me" }, { path: "/v1?key=x" }, { path: "/%2e%2e" }, { method: "DELETE" }, { headers: {} }, { fields: ["token"] }, { inputs: { secret: "string" } }]) {
    expect(proposal({ ...ask, definition: { ...custom.definition, routes: { issues: { ...search, ...change } } } })).toBeNull();
  }
  const bad = { ...custom, definition: { ...custom.definition, routes: { issues: search, extra: search } } };
  expect(await rpc.editConnector(owner, garden, ads, { op: "connect", recipe: bad, secret })).toHaveProperty("error");
});

it("routes development calls only to the authenticated loopback service and never follows redirects", async () => {
  const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.redirect("https://other.example.com"));
  await runInDurableObject(vault(env, FOUNDER), async (_, state) => {
    const { ConnectorStore } = await import("../src/connectors/api");
    const store = new ConnectorStore(state.storage.sql, { ...env, CUSTOM_CONNECTOR_EGRESS: "development", CONNECTOR_DEV_PORT: "52431", CONNECTOR_DEV_TOKEN: "demo-only" });
    expect(await store.edit(FOUNDER, garden, ads, { op: "connect", recipe: custom, secret })).toEqual({ ok: true });
    expect(await store.call(FOUNDER, garden, ads, "issues", { page: 1 })).toEqual({ error: "The provider returned HTTP 302." });
    sent.mockResolvedValueOnce(new Response(null, { status: 502, headers: { "x-bucky-connector-transport": "unavailable" } }));
    expect(await store.call(FOUNDER, garden, ads, "issues", { page: 1 })).toEqual({ error: "The development Gateway could not connect to the provider. Try again later." });
  });
  expect(sent).toHaveBeenCalledTimes(2);
  const [url, init] = sent.mock.calls[0]!;
  expect(url).toBe("http://127.0.0.1:52431");
  expect(new Headers(init!.headers).get("x-dev-target")).toBe("https://api.example.com/v1/issues?page=1");
  expect(new Headers(init!.headers).get("x-dev-token")).toBe("demo-only");
});

it("tells the bot to ask for a new key only when the provider refuses the saved one", async () => {
  expect(await rpc.editConnector(owner, garden, ads, { op: "connect", recipe: access, secret })).toEqual({ ok: true });
  const sent = vi.spyOn(globalThis, "fetch");
  const answer = (status: number) => {
    sent.mockResolvedValueOnce(Response.json({ error: "Not allowed" }, { status }));
    return rpc.callConnector(FOUNDER, garden, ads, "request", { method: "GET", path: "/orders" });
  };
  for (const status of [401, 403]) expect(await answer(status)).toEqual({ error: expect.stringMatching(`HTTP ${status}\\..*replace:true`) });
  for (const status of [404, 500]) expect(await answer(status)).toEqual({ error: `The provider returned HTTP ${status}.` });
});

it("never uses write authority or a changed recipe for a scoped connector read", async () => {
  expect(await rpc.editConnector(owner, garden, ads, { op: "connect", recipe: access, secret })).toEqual({ ok: true });
  const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ amount: 12, apiKey: secret }));
  const get = { method: "GET", path: "/orders" };
  const read = (input: Record<string, unknown>) => rpc.readConnector(FOUNDER, garden, ads, "request", input, access);
  for (const method of ["POST", "PUT", "DELETE", "PATCH", "get"]) expect(await read({ ...get, method })).toHaveProperty("error");
  expect(await read({ ...get, body: {} })).toHaveProperty("error");
  expect(await read({ ...get, path: "https://other.example.com" })).toHaveProperty("error");
  expect(await rpc.readConnector(FOUNDER, garden, ads, "request", get, { ...access, definition: { ...access.definition, host: "other.example.org" } })).toHaveProperty("error");
  expect(await rpc.readConnector(FOUNDER, "neighbor" as BotId, ads, "request", get, access)).toHaveProperty("error");
  expect(sent).not.toHaveBeenCalled();
  expect(await read(get)).toEqual({ ok: true, text: JSON.stringify({ status: 200, data: { amount: 12 } }) });
  await rpc.editConnector(owner, garden, ads, { op: "toggle", enabled: false });
  expect(await read(get)).toHaveProperty("error");
  expect(sent).toHaveBeenCalledTimes(1);
});

it("rechecks the grant when a batch read completes after revocation", async () => {
  await rpc.editConnector(owner, garden, ads, { op: "connect", recipe: custom, secret });
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    await wait;
    return Response.json({ data: { items: [{ id: 1, title: "Private" }] } });
  });
  const response = rpc.readConnector(FOUNDER, garden, ads, "issues", { page: 1 }, custom);
  await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
  await rpc.editConnector(owner, garden, ads, { op: "remove" });
  release();
  expect(await response).toHaveProperty("error");
});

it("adds and revokes named credentials without changing the original request or disclosing other secrets", async () => {
  const base = { ...access, definition: { ...access.definition, auth: "x-api-key" as const } };
  const extra = [
    { key: "refunds", header: "X-Refund-Secret", reason: "Issue refunds" },
    { key: "reports", header: "X-API-Key", reason: "Read reports" },
  ];
  const full = { ...base, definition: { ...base.definition, extra } };
  const additions = { refunds: "secret-for-refunds", reports: "report-key-private" };
  const input = { method: "GET", path: "/orders" };
  const edit = (recipe: typeof base, previous: typeof base, secret: Record<string, string>) =>
    rpc.editConnector(owner, garden, ads, { op: "connect", recipe, previous, secret });
  expect(await rpc.editConnector(owner, garden, ads, { op: "connect", recipe: base, secret })).toEqual({ ok: true });
  const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ id: 7 }));
  expect(await request({ ...input, credentials: ["refunds"] })).toHaveProperty("error");
  expect(await edit(full, base, { refunds: additions.refunds })).toHaveProperty("error");
  expect(await edit(full, base, { ...additions, "api-key": "overwritten" })).toHaveProperty("error");
  expect(await edit({ ...full, definition: { ...full.definition, host: "elsewhere.example.com" } }, base, additions)).toHaveProperty("error");
  expect(await edit(full, base, additions)).toEqual({ ok: true });
  expect(await edit(full, base, additions)).toHaveProperty("error");
  for (const credentials of [[], ["unknown"], ["api-key", "reports"], ["reports", "reports"], { refunds: true }]) {
    expect(await request({ ...input, credentials })).toHaveProperty("error");
  }
  expect(await call("other" as BotId, "request", input)).toHaveProperty("error");
  expect(sent).not.toHaveBeenCalled();
  expect(await request(input)).toHaveProperty("ok");
  expect(await request({ ...input, credentials: ["api-key", "refunds"] })).toHaveProperty("ok");
  expect(await rpc.readConnector(FOUNDER, garden, ads, "request", { ...input, credentials: ["reports"] }, full)).toHaveProperty("ok");
  const headers = sent.mock.calls.map(([, options]) => new Headers(options?.headers));
  expect(headers.map(h => h.get("x-api-key"))).toEqual([secret, secret, additions.reports]);
  expect(headers.map(h => h.get("x-refund-secret"))).toEqual([null, additions.refunds, null]);
  expect(await rpc.readConnector(FOUNDER, garden, ads, "request", input, base)).toHaveProperty("error");
  for (const reflected of [additions.refunds, btoa(additions.reports), secret]) {
    sent.mockResolvedValueOnce(Response.json({ data: reflected }));
    expect(await request(input)).toHaveProperty("error");
  }
  expect(await edit(full, full, { reports: "replaced-reports-key" })).toEqual({ ok: true });
  expect(await request({ ...input, credentials: ["reports", "refunds"] })).toHaveProperty("ok");
  const last = new Headers(sent.mock.calls.at(-1)![1]?.headers);
  expect(last.get("x-api-key")).toBe("replaced-reports-key");
  expect(last.get("x-refund-secret")).toBe(additions.refunds);
  const stored = await runInDurableObject(vault(env, FOUNDER), (_, state) => state.storage.sql.exec("SELECT * FROM connector_access").toArray());
  for (const value of [secret, additions.refunds, "replaced-reports-key"]) expect(JSON.stringify(stored)).not.toContain(value);
  expect(await edit(base, full, {})).toEqual({ ok: true });
  expect(await request({ ...input, credentials: ["reports"] })).toHaveProperty("error");
  expect(await request(input)).toHaveProperty("ok");
  expect(new Headers(sent.mock.calls.at(-1)![1]?.headers).get("x-api-key")).toBe(secret);
});

it("supports multiple keys up front and checks credential bindings before making any request", async () => {
  const fields = [{ key: "app", header: "DD-API-KEY" }, { key: "org", header: "DD-APPLICATION-KEY" }];
  const definition = { ...access.definition, auth: "headers" as const, fields };
  const ask = { id: ads, reason: "Read orders", provider: "api", definition };
  for (const header of ["host", "X-Dev-Token", "cookie", "x-forwarded-id", "connection", "DD-API-KEY", "Foo\nBar-key"]) {
    expect(proposal({ ...ask, definition: { ...definition, fields: [fields[0], { key: "test", header }] } })).toBeNull();
  }
  expect(proposal({ ...ask, definition: { ...definition, fields: [{ ...fields[0], value: secret }] } })).toBeNull();
  const grant = { op: "connect" as const, recipe: { ...access, definition } };
  expect(await rpc.editConnector(owner, garden, ads, { ...grant, secret: { app: secret } })).toHaveProperty("error");
  const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ count: 5 }));
  expect(await rpc.editConnector(owner, garden, ads, { ...grant, secret: { app: secret, org: "application-secret" } })).toEqual({ ok: true });
  const input = { method: "GET", path: "/records" };
  expect(await request(input)).toHaveProperty("ok");
  const headers = new Headers(sent.mock.calls[0]![1]?.headers);
  expect(headers.get("dd-api-key")).toBe(secret);
  expect(headers.get("dd-application-key")).toBe("application-secret");
  const pair = { "basic.username": "account-key", "basic.password": secret };
  expect(await rpc.editConnector(owner, garden, "test", { op: "connect", recipe: { ...access, definition: { ...access.definition, auth: "basic" } }, secret: pair })).toEqual({ ok: true });
  const basic = "Basic " + btoa("account-key:" + secret);
  sent.mockResolvedValueOnce(Response.json({ data: basic }));
  expect(await rpc.callConnector(FOUNDER, garden, "test", "request", input)).toHaveProperty("error");
  expect(new Headers(sent.mock.calls[1]![1]?.headers).get("authorization")).toBe(basic);
});
