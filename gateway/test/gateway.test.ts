import { applyD1Migrations, env, reset } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SoftAuthenticator } from "./authenticator";

const ORIGIN = "https://gw.example.com";
const TEAM = "team.cloudflareaccess.com";
const VOLUME = { location_code: 2158, language_code: "zh_TW", keywords: ["線上課程平台", "開課平台"] };

type Call = { url: string; init?: RequestInit; body?: string };
let calls: Call[] = [];
let upstream: (url: string, body?: string) => Response;
let google: (url: string, init?: RequestInit) => Response;
let keyPair: CryptoKeyPair;
let jwk: JsonWebKey & { kid: string };
const realFetch = globalThis.fetch;

function book() {
  return env.LEDGER.get(env.LEDGER.idFromName("ledger"));
}

function gateway(path: string, init: RequestInit = {}) {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
}

function call(op: string, task: unknown, token: string, runToken?: string, method = "POST", provider = "dataforseo") {
  return gateway(`/v1/${provider}/${op}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(runToken ? { "x-skills-run": runToken } : {}) },
    body: method === "POST" ? JSON.stringify(task) : undefined,
  });
}

function b64url(bytes: Uint8Array | string): string {
  const raw = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function accessJwt(claims: Record<string, unknown> = {}): Promise<string> {
  const head = b64url(JSON.stringify({ alg: "RS256", kid: jwk.kid }));
  const body = b64url(
    JSON.stringify({ aud: ["aud-tag"], iss: `https://${TEAM}`, email: "owner@example.com", exp: Math.floor(Date.now() / 1000) + 600, ...claims }),
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(signature))}`;
}

async function asOwner(path: string, init: RequestInit = {}, claims: Record<string, unknown> = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-access-jwt-assertion", await accessJwt(claims));
  return gateway(path, { ...init, headers });
}

function form(fields: Record<string, string>): RequestInit {
  return { method: "POST", body: new URLSearchParams(fields), headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" } };
}

async function ownerJson(path: string, body: unknown) {
  const response = await asOwner(path, { method: "POST", body: JSON.stringify(body), headers: { origin: ORIGIN, "content-type": "application/json" } });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

async function registerPasskey(device: SoftAuthenticator, name: string, existing?: SoftAuthenticator) {
  let step = await ownerJson("/admin/passkeys/options", { name });
  if (step.body.authorize) {
    if (!existing) return step;
    step = await ownerJson("/admin/passkeys/authorize", { challengeId: step.body.challengeId, response: await existing.assert(step.body.options, ORIGIN) });
    if (step.status !== 200) return step;
  }
  return ownerJson("/admin/passkeys/register", { challengeId: step.body.challengeId, response: await device.register(step.body.options, ORIGIN) });
}

async function visitor(path: string, body: unknown) {
  const response = await gateway(path, { method: "POST", body: JSON.stringify(body), headers: { origin: ORIGIN, "content-type": "application/json" } });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

async function decideTicket(ticket: string, decision: string, device: SoftAuthenticator) {
  const { body } = await visitor(`/approve/${ticket}/options`, { decision });
  return visitor(`/approve/${ticket}/verify`, { challengeId: body.challengeId, response: await device.assert(body.options, ORIGIN) });
}

const approve = (ticket: string, device: SoftAuthenticator) => decideTicket(ticket, "approve", device);

async function allow(grant: string, device: SoftAuthenticator, extra: Record<string, unknown> = {}, decision = "allow") {
  const { body } = await visitor(`/approve/grant/${grant}/options`, { decision, ...extra });
  return visitor(`/approve/grant/${grant}/verify`, { challengeId: body.challengeId, response: await device.assert(body.options, ORIGIN), ...extra });
}

async function requestGrant(token: string, extra: Record<string, unknown> = {}) {
  const response = await gateway("/v1/grants", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ run: "r-20261130-1", label: "keyword research for coursekit.com", cap_usd: 0.1, basis: "search volume for two keyword sets", ...extra }),
  });
  return { status: response.status, body: (await response.json()) as { grant: string; status: string; run_token: string; approve_url: string } };
}

const ok = (cost: number) => new Response(JSON.stringify({ status_code: 20000, cost, tasks: [{ status_code: 20000, result: [{ items: [] }] }] }));

beforeAll(async () => {
  keyPair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  jwk = { ...((await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey), kid: "test-key" };
});

let owner: SoftAuthenticator;
let token: string;

beforeEach(async () => {
  await applyD1Migrations(env.TELEMETRY, env.TEST_MIGRATIONS);
  calls = [];
  upstream = () => ok(0.075);
  google = (url) =>
    url === "https://oauth2.googleapis.com/token"
      ? new Response(JSON.stringify({ access_token: "at-1", expires_in: 3600 }))
      : new Response(JSON.stringify({ rows: [{ keys: ["線上課程"], clicks: 3 }] }));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url, init, body });
    if (url === `https://${TEAM}/cdn-cgi/access/certs`) return new Response(JSON.stringify({ keys: [jwk] }));
    if (url.startsWith("https://ntfy.sh/")) return new Response("{}");
    if (url.startsWith("https://api.dataforseo.com/v3/")) return upstream(url, body);
    if (/^https:\/\/([a-z0-9]+\.)?googleapis\.com\//.test(url)) return google(url, init);
    if (/google/.test(url)) throw new Error(`unmocked Google request ${url}`);
    return realFetch(input, init);
  });
  owner = await SoftAuthenticator.create();
  expect((await registerPasskey(owner, "MacBook")).status).toBe(200);
  token = await book().createToken("laptop");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

const upstreamCalls = () => calls.filter((c) => c.url.startsWith("https://api.dataforseo.com/"));
const pushes = () => calls.filter((c) => c.url.startsWith("https://ntfy.sh/"));

describe("machine tokens", () => {
  it("refuses a request without a valid token and lists the menu with one", async () => {
    expect((await gateway("/v1/operations")).status).toBe(401);
    expect((await call("search-volume", VOLUME, "sg_wrong")).status).toBe(401);
    const menu = (await (await gateway("/v1/operations", { headers: { authorization: `Bearer ${token}` } })).json()) as { operations: { name: string }[] };
    expect(menu.operations.map((o) => o.name)).toContain("search-volume");
  });

  it("stops accepting a token the owner revokes", async () => {
    const created = await (await asOwner("/admin/tokens", form({ name: "desktop" }))).text();
    const desktop = /<code>(sg_[A-Za-z0-9_-]+)<\/code>/.exec(created)![1];
    expect((await gateway("/v1/status", { headers: { authorization: `Bearer ${desktop}` } })).status).toBe(200);
    expect((await asOwner("/admin/tokens/desktop/revoke", form({}))).status).toBe(303);
    expect((await gateway("/v1/status", { headers: { authorization: `Bearer ${desktop}` } })).status).toBe(401);
  });
});

describe("the menu", () => {
  it("rejects fields, sizes, and operations the menu does not allow, before any spending", async () => {
    const bad = await call("search-volume", { ...VOLUME, keywords: Array(1001).fill("x"), url: "https://evil.example" }, token);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { problems: string[] }).problems).toEqual([
      "url: not a field of search-volume",
      "keywords: must be a list of 1 to 1000 keywords of up to 80 characters each",
    ]);
    expect((await call("keyword-ideas", { location_code: 2158, language_code: "zh-TW", keywords: ["a"] }, token)).status).toBe(400);
    expect((await call("serp", { location_code: 2158, language_code: "zh-TW", keyword: "a", depth: 700 }, token)).status).toBe(400);
    expect((await call("everything", {}, token)).status).toBe(404);
    expect(upstreamCalls()).toHaveLength(0);
  });
});

describe("per-call approval", () => {
  it("holds every paid call until the owner approves it with a passkey, then runs it once with the request the gateway builds", async () => {
    const held = await call("search-volume", VOLUME, token);
    expect(held.status).toBe(402);
    const ticket = (await held.json()) as { ticket: string; approve_url: string; price_usd: number };
    expect(ticket.price_usd).toBeCloseTo(0.09);
    expect(ticket.approve_url).toBe(`${ORIGIN}/approve/${ticket.ticket}`);
    await vi.waitFor(() => expect(pushes()).toHaveLength(1));
    expect(new Headers(pushes()[0].init?.headers).get("click")).toBe(ticket.approve_url);
    expect(((await (await call("search-volume", VOLUME, token)).json()) as { ticket: string }).ticket).toBe(ticket.ticket);
    expect(pushes()).toHaveLength(1);

    const page = await (await gateway(`/approve/${ticket.ticket}`)).text();
    expect(page).toContain("Approve $0.09 with passkey");
    expect((await approve(ticket.ticket, owner)).body).toEqual({ next: `/approve/${ticket.ticket}` });

    const ran = await call("search-volume", VOLUME, token);
    expect(ran.status).toBe(200);
    expect(ran.headers.get("x-gateway-via")).toBe("ticket");
    const [sent] = upstreamCalls();
    expect(sent.url).toBe("https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/live");
    expect(new Headers(sent.init?.headers).get("authorization")).toBe(`Basic ${btoa("login:password")}`);
    expect(JSON.parse(sent.body!)).toEqual([VOLUME]);
    expect((await book().status()).spent_usd).toBeCloseTo(0.075);
    expect((await call("search-volume", VOLUME, token)).status).toBe(402);
    expect(upstreamCalls()).toHaveLength(1);
  });

  it("accepts only a fresh, user-verified signature from a registered passkey for that request", async () => {
    const { ticket } = (await (await call("search-volume", VOLUME, token)).json()) as { ticket: string };
    const stranger = await SoftAuthenticator.create();
    expect((await approve(ticket, stranger)).status).toBe(400);
    const tapOnly = await SoftAuthenticator.create(false);
    expect((await registerPasskey(tapOnly, "no biometrics", owner)).status).toBe(400);

    const { body: burned } = await visitor(`/approve/${ticket}/options`, { decision: "approve" });
    expect((await visitor(`/approve/${ticket}/verify`, { challengeId: burned.challengeId, response: await stranger.assert(burned.options, ORIGIN) })).status).toBe(400);
    expect((await visitor(`/approve/${ticket}/verify`, { challengeId: burned.challengeId, response: await owner.assert(burned.options, ORIGIN) })).status).toBe(400);
    const { body } = await visitor(`/approve/${ticket}/options`, { decision: "approve" });
    const response = await owner.assert(body.options, ORIGIN);
    expect((await visitor(`/approve/${ticket}/verify`, { challengeId: body.challengeId, response })).status).toBe(200);
    expect((await visitor(`/approve/${ticket}/verify`, { challengeId: body.challengeId, response })).status).toBe(409);

    const other = (await (await call("search-volume", { ...VOLUME, keywords: ["b"] }, token)).json()) as { ticket: string };
    const otherOptions = (await visitor(`/approve/${other.ticket}/options`, { decision: "approve" })).body;
    const elsewhere = await owner.assert(otherOptions.options, "https://evil.example");
    expect((await visitor(`/approve/${other.ticket}/verify`, { challengeId: otherOptions.challengeId, response: elsewhere })).status).toBe(400);
    const third = (await (await call("search-volume", { ...VOLUME, keywords: ["c"] }, token)).json()) as { ticket: string };
    const forThird = (await visitor(`/approve/${third.ticket}/options`, { decision: "approve" })).body;
    expect((await visitor(`/approve/${other.ticket}/verify`, { challengeId: forThird.challengeId, response: await owner.assert(forThird.options, ORIGIN) })).status).toBe(400);
    expect([(await book().ticket(other.ticket))!.status, (await book().ticket(third.ticket))!.status]).toEqual(["pending", "pending"]);
  });

  it("denies only with the owner's passkey, binds the answer to the signature, and keeps a denied request denied", async () => {
    const { ticket } = (await (await call("search-volume", VOLUME, token)).json()) as { ticket: string };
    expect((await gateway(`/approve/${ticket}`, form({ decision: "deny" }))).status).toBe(404);
    expect((await decideTicket(ticket, "deny", await SoftAuthenticator.create())).status).toBe(400);
    expect((await visitor(`/approve/${ticket}/options`, { decision: "maybe" })).status).toBe(400);
    expect((await book().ticket(ticket))!.status).toBe("pending");
    const { body } = await visitor(`/approve/${ticket}/options`, { decision: "deny" });
    const signed = await visitor(`/approve/${ticket}/verify`, { challengeId: body.challengeId, response: await owner.assert(body.options, ORIGIN), decision: "approve" });
    expect(signed.status).toBe(200);
    expect(await book().ticket(ticket)).toMatchObject({ status: "denied", decided_by: "passkey MacBook" });
    const again = await call("search-volume", VOLUME, token);
    expect(again.status).toBe(403);
    expect(((await again.json()) as { error: string }).error).toBe("denied");
    expect(pushes()).toHaveLength(1);
    expect(upstreamCalls()).toHaveLength(0);
  });

  it("runs free operations without asking and charges nothing for a failed call", async () => {
    upstream = (url) => (url.endsWith("appendix/user_data") ? ok(0) : new Response(JSON.stringify({ status_code: 40501, cost: 0 })));
    expect((await call("user-data", null, token, undefined, "GET")).status).toBe(200);
    const { ticket } = (await (await call("search-volume", VOLUME, token)).json()) as { ticket: string };
    await approve(ticket, owner);
    expect((await call("search-volume", VOLUME, token)).status).toBe(200);
    expect((await book().status()).spent_usd).toBe(0);
  });
});

describe("Google", () => {
  const google_ = (op: string, task: unknown, method = "POST") => call(op, task, token, undefined, method, "google");
  const query = { startDate: "2026-11-01", endDate: "2026-11-28", dimensions: ["query"], rowLimit: 25000, startRow: 0 };

  it("runs read-only Search Console and Google Ads calls with credentials only the gateway holds", async () => {
    const answer = await google_("gsc-query", { site_url: "sc-domain:coursekit.com", body: query });
    expect(answer.status).toBe(200);
    const text = await answer.text();
    expect(JSON.parse(text).rows[0].clicks).toBe(3);
    for (const secret of ["client-secret", "refresh-1", "at-1"]) expect(text).not.toContain(secret);
    const refresh = calls.find((c) => c.url === "https://oauth2.googleapis.com/token")!;
    expect(new URLSearchParams(refresh.body).get("refresh_token")).toBe("refresh-1");
    const sent = calls.find((c) => c.url.includes("searchAnalytics"))!;
    expect(sent.url).toBe("https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Acoursekit.com/searchAnalytics/query");
    expect(new Headers(sent.init?.headers).get("authorization")).toBe("Bearer at-1");
    expect(JSON.parse(sent.body!)).toEqual(query);

    const ideas = { language: "languageConstants/1018", geoTargetConstants: ["geoTargetConstants/2158"], keywordSeed: { keywords: ["線上課程"] } };
    expect((await google_("ads-keyword-ideas", { customer_id: "123-456-7890", login_customer_id: "9876543210", body: ideas })).status).toBe(200);
    const ads = calls.find((c) => c.url.includes("generateKeywordIdeas"))!;
    expect(ads.url).toBe("https://googleads.googleapis.com/v26/customers/1234567890:generateKeywordIdeas");
    expect(new Headers(ads.init?.headers).get("login-customer-id")).toBe("9876543210");
    expect((await google_("gsc-sites", undefined, "GET")).status).toBe(200);
    expect(calls.filter((c) => c.url === "https://oauth2.googleapis.com/token")).toHaveLength(1);
  });

  it("offers no call that changes anything, and refuses fields Google calls do not take", async () => {
    const menu = (await (await gateway("/v1/operations", { headers: { authorization: `Bearer ${token}` } })).json()) as { operations: { name: string }[] };
    expect(menu.operations.map((o) => o.name).filter((n) => /^(gsc|ads)-/.test(n)).sort()).toEqual(
      ["ads-customers", "ads-historical-metrics", "ads-keyword-ideas", "ads-search", "gsc-inspect", "gsc-query", "gsc-sites"],
    );
    const refused = await google_("ads-search", { customer_id: "12345", query: "SELECT campaign.id FROM campaign", operations: [{ remove: "x" }] });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { problems: string[] }).problems).toEqual(
      expect.arrayContaining(["operations: not a field of ads-search", "customer_id: must be a Google Ads customer id of 10 digits"]),
    );
    expect((await google_("gsc-query", { site_url: "sc-domain:x.com", body: { ...query, mutate: true } })).status).toBe(400);
    expect((await call("gsc-sites", undefined, token, undefined, "GET", "dataforseo")).status).toBe(404);
    expect(calls.some((c) => c.url.includes("googleapis"))).toBe(false);
  });

  it("answers 503 until the owner gives it Google's credentials", async () => {
    const saved = env.GOOGLE_REFRESH_TOKEN;
    (env as { GOOGLE_REFRESH_TOKEN?: string }).GOOGLE_REFRESH_TOKEN = undefined;
    try {
      const answer = await google_("gsc-sites", undefined, "GET");
      expect(answer.status).toBe(503);
      expect(((await answer.json()) as { message: string }).message).toContain("GOOGLE_REFRESH_TOKEN");
    } finally {
      (env as { GOOGLE_REFRESH_TOKEN?: string }).GOOGLE_REFRESH_TOKEN = saved;
    }
  });
});

describe("telemetry", () => {
  const str = (key: string, value: string) => ({ key, value: { stringValue: value } });
  const num = (key: string, value: number) => ({ key, value: { doubleValue: value } });
  const logs = (service: string, records: unknown[]) => ({
    resourceLogs: [{ resource: { attributes: [str("service.name", service)] }, scopeLogs: [{ scope: { name: "test" }, logRecords: records }] }],
  });
  const send = (body: unknown, init: RequestInit = {}) =>
    gateway("/otlp/v1/logs", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      ...init,
    });
  const rows = async () => (await env.TELEMETRY.prepare("SELECT * FROM events ORDER BY ts").all<Record<string, any>>()).results;

  it("keeps each OTLP log record's names and numbers, never its text", async () => {
    const answer = await send(
      logs("claude-code", [
        {
          timeUnixNano: "1764570000000000000",
          body: { stringValue: "claude_code.api_request" },
          attributes: [
            str("event.name", "api_request"), str("session.id", "s-1"), str("model", "claude-opus-5-5"), str("cost_usd", "0.0123"),
            str("input_tokens", "1200"), str("output_tokens", "80"), str("prompt", "my secret plan"), str("user.email", "me@example.com"),
          ],
        },
        {
          timeUnixNano: "1764570001000000000",
          body: { stringValue: "claude_code.tool_result" },
          attributes: [
            str("event.name", "tool_result"), str("session.id", "s-1"), str("tool_name", "Bash"), str("success", "false"),
            num("duration_ms", 812.5), str("tool_input", '{"command":"cat .env"}'), num("tool_input_size_bytes", 40),
          ],
        },
      ]),
    );
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ partialSuccess: {} });
    const [request, tool] = await rows();
    expect(request).toMatchObject({ machine: "laptop", source: "claude-code", event: "api_request", session: "s-1", model: "claude-opus-5-5",
      cost_usd: 0.0123, input_tokens: 1200, output_tokens: 80, ts: 1764570000000 });
    expect(tool).toMatchObject({ event: "tool_result", tool: "Bash", success: 0, duration_ms: 812.5 });
    const stored = JSON.stringify(await rows());
    for (const text of ["my secret plan", "me@example.com", "cat .env"]) expect(stored).not.toContain(text);
    expect(JSON.parse(tool.attrs)).toEqual({ tool_input_size_bytes: 40 });
  });

  it("takes a skills hook event with its skill and agent", async () => {
    await send(logs("skills-hooks", [{ timeUnixNano: "1764570002000000000", attributes: [
      str("event.name", "skills.tool_start"), str("session.id", "s-2"), str("agent", "codex"), str("tool", "Skill"), str("skill", "reflect"),
    ] }]));
    expect((await rows())[0]).toMatchObject({ source: "skills-hooks", event: "skills.tool_start", agent: "codex", tool: "Skill", skill: "reflect" });
  });

  it("records every call the gateway makes for a machine, with its session, cost, duration, and outcome", async () => {
    const session = { "x-skills-session": "s-42", "x-skills-agent": "claude" };
    const call_ = (op: string, task: unknown, provider = "dataforseo", headers: Record<string, string> = session) =>
      gateway(`/v1/${provider}/${op}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
        body: JSON.stringify(task),
      });
    const grant = await requestGrant(token, { cap_usd: 1 });
    await allow(grant.body.grant, owner);
    const paid = await gateway("/v1/dataforseo/search-volume", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-skills-run": grant.body.run_token, ...session },
      body: JSON.stringify(VOLUME),
    });
    expect(paid.status).toBe(200);
    expect((await call_("gsc-sites", {}, "google")).status).toBe(405);
    expect((await call_("gsc-query", { site_url: "sc-domain:x.com", body: { startDate: "2026-11-01", endDate: "2026-11-02" } }, "google", {})).status).toBe(200);
    upstream = () => {
      throw new Error("connection reset");
    };
    expect((await call_("user-data", {}, "dataforseo")).status).toBe(405);
    expect((await gateway("/v1/dataforseo/user-data", { headers: { authorization: `Bearer ${token}`, ...session } })).status).toBe(502);
    const calls = (await env.TELEMETRY.prepare("SELECT * FROM events WHERE event = 'gateway.call' ORDER BY id").all<Record<string, any>>()).results;
    expect(calls.map((c) => [c.tool, c.session, c.agent, c.cost_usd, c.success, c.source, c.machine])).toEqual([
      ["search-volume", "s-42", "claude", 0.075, 1, "gateway", "laptop"],
      ["gsc-query", null, null, 0, 1, "gateway", "laptop"],
      ["user-data", "s-42", "claude", 0, 0, "gateway", "laptop"],
    ]);
    expect(calls.every((c) => c.duration_ms >= 0)).toBe(true);
    expect(JSON.parse(calls[0].attrs)).toMatchObject({ provider: "dataforseo", via: "grant", estimate_usd: expect.any(Number), status: 200 });
  });

  it("refuses an unknown machine, protobuf, and an oversized batch", async () => {
    expect((await send(logs("x", []), { headers: { "content-type": "application/json" } })).status).toBe(401);
    const proto = await send(logs("x", []), { headers: { authorization: `Bearer ${token}`, "content-type": "application/x-protobuf" } });
    expect(proto.status).toBe(415);
    expect(((await proto.json()) as { message: string }).message).toContain("http/json");
    const many = Array.from({ length: 2001 }, (_, n) => ({ timeUnixNano: String(n), attributes: [str("event.name", "x")] }));
    expect((await send(logs("x", many))).status).toBe(413);
    expect(await rows()).toEqual([]);
  });
});

describe("autonomous grants", () => {
  it("let a run spend without asking, up to the amount the owner allowed with a passkey, until the run ends", async () => {
    const requested = await requestGrant(token);
    expect(requested.status).toBe(201);
    expect(requested.body.status).toBe("pending");
    expect(requested.body.approve_url).toBe(`${ORIGIN}/approve/grant/${requested.body.grant}`);
    await vi.waitFor(() => expect(pushes()).toHaveLength(1));
    const run = requested.body.run_token;

    const pending = await call("search-volume", VOLUME, token, run);
    expect(pending.status).toBe(402);
    expect(((await pending.json()) as { message: string }).message).toContain(`allows it once for the whole run at ${ORIGIN}/approve/grant/`);

    expect((await allow(requested.body.grant, owner, { cap: 999, cap_usd: 999 })).status).toBe(200);
    upstream = () => ok(0.06);
    const first = await call("search-volume", { ...VOLUME, keywords: ["一"] }, token, run);
    expect(first.status).toBe(200);
    expect(first.headers.get("x-gateway-via")).toBe("grant");
    const over = await call("search-volume", { ...VOLUME, keywords: ["二"] }, token, run);
    expect(over.status).toBe(402);
    expect(((await over.json()) as { message: string }).message).toContain("may spend $0.04 more of the $0.10");
    expect((await call("search-volume", { ...VOLUME, keywords: ["三"] }, token)).status).toBe(402);

    const current = (await (await gateway("/v1/grants/current", { headers: { authorization: `Bearer ${token}`, "x-skills-run": run } })).json()) as Record<string, unknown>;
    expect(current).toMatchObject({ status: "active", cap_usd: 0.1, spent_usd: 0.06 });
    const ended = await gateway("/v1/grants/current/end", { method: "POST", headers: { authorization: `Bearer ${token}`, "x-skills-run": run } });
    expect(((await ended.json()) as { status: string }).status).toBe("ended");
    expect((await call("search-volume", { ...VOLUME, keywords: ["四"] }, token, run)).status).toBe(402);
  });

  it("let only one of two parallel calls through when the grant fits one", async () => {
    const { body } = await requestGrant(token);
    await allow(body.grant, owner);
    upstream = () => ok(0.09);
    const statuses = (
      await Promise.all([call("search-volume", VOLUME, token, body.run_token), call("search-volume", { ...VOLUME, keywords: ["另一組"] }, token, body.run_token)])
    ).map((r: Response) => r.status);
    expect(statuses.sort()).toEqual([200, 402]);
  });

  it("ask the owner to allow exactly the cap the run asked for, with what it counts and the prices", async () => {
    const requested = await requestGrant(token, { cap_usd: 0.62, basis: "40 keyword-ideas calls and 20 SERPs" });
    await vi.waitFor(() => expect(new Headers(pushes().at(-1)?.init?.headers).get("title")).toBe("Allow a run to spend up to $0.62"));
    const page = await (await gateway(`/approve/grant/${requested.body.grant}`)).text();
    expect(page).toContain("This run asks to spend up to $0.62 without asking you.");
    expect(page).toContain("Allow with passkey");
    expect(page).toContain("40 keyword-ideas calls and 20 SERPs");
    expect(page).toContain("per 10 results of depth");
    expect(page).not.toContain("<input");

    for (const bad of [{ cap_usd: undefined }, { cap_usd: 0 }, { cap_usd: -1 }, { cap_usd: "5" }, { basis: undefined }, { basis: " " }, { basis: "x".repeat(501) }]) {
      expect((await requestGrant(token, bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("tell only the machine that asked how the owner answered, so it can wait instead of being told", async () => {
    const statusOf = async (path: string, as = token) => {
      const r = await gateway(path, { headers: { authorization: `Bearer ${as}` } });
      return r.status === 200 ? ((await r.json()) as { status: string }).status : r.status;
    };
    const { ticket } = (await (await call("search-volume", VOLUME, token)).json()) as { ticket: string };
    const { body } = await requestGrant(token);
    expect(await statusOf(`/v1/tickets/${ticket}`)).toBe("pending");
    expect(await statusOf(`/v1/grants/${body.grant}`)).toBe("pending");
    const other = await book().createToken("other-machine");
    expect(await statusOf(`/v1/tickets/${ticket}`, other)).toBe(404);
    expect(await statusOf(`/v1/grants/${body.grant}`, other)).toBe(404);
    expect(await statusOf(`/v1/tickets/${ticket}`, "sg_wrong")).toBe(401);
    await approve(ticket, owner);
    await allow(body.grant, owner);
    expect(await statusOf(`/v1/tickets/${ticket}`)).toBe("approved");
    expect(await statusOf(`/v1/grants/${body.grant}`)).toBe("active");
  });

  it("allow a run to run the exact commands the owner read, with or without spending", async () => {
    const deploy = "npx wrangler deploy --env production";
    const { body } = await requestGrant(token, { cap_usd: 0, basis: "", commands: [deploy] });
    await vi.waitFor(() => expect(new Headers(pushes().at(-1)?.init?.headers).get("title")).toBe("Allow a run to run 1 command"));
    const page = await (await gateway(`/approve/grant/${body.grant}`)).text();
    expect(page).toContain(`<code>${deploy}</code>`);
    expect(page).not.toContain('class="price"');
    const current = async () =>
      (await (await gateway("/v1/grants/current", { headers: { authorization: `Bearer ${token}`, "x-skills-run": body.run_token } })).json()) as Record<string, unknown>;
    expect(await current()).toMatchObject({ status: "pending", commands: [deploy] });
    await allow(body.grant, owner);
    expect(await current()).toMatchObject({ status: "active", cap_usd: 0, commands: [deploy] });
    expect((await call("search-volume", VOLUME, token, body.run_token)).status).toBe(402);

    const both = await requestGrant(token, { commands: ["git push origin main"] });
    await vi.waitFor(() => expect(new Headers(pushes().at(-1)?.init?.headers).get("title")).toBe("Allow a run to spend up to $0.10 and run 1 command"));
    expect(both.status).toBe(201);
    for (const bad of [{ cap_usd: 0, commands: [] }, { commands: "git push" }, { commands: [""] }, { commands: Array(11).fill("x") }]) {
      expect((await requestGrant(token, bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("can be declined with the owner's passkey from the approval page", async () => {
    const { body } = await requestGrant(token);
    expect((await allow(body.grant, await SoftAuthenticator.create(), {}, "decline")).status).toBe(400);
    expect((await allow(body.grant, owner, {}, "decline")).status).toBe(200);
    expect((await book().grant(body.grant))!.status).toBe("ended");
    expect((await call("search-volume", VOLUME, token, body.run_token)).status).toBe(402);
  });

  it("can be ended by the owner, and a run token never works before it is allowed", async () => {
    const { body } = await requestGrant(token);
    expect((await asOwner(`/admin/grants/${body.grant}/end`, form({}))).status).toBe(303);
    expect((await visitor(`/approve/grant/${body.grant}/options`, { decision: "allow" })).status).toBe(409);
    expect((await call("search-volume", VOLUME, token, body.run_token)).status).toBe(402);
    expect(upstreamCalls()).toHaveLength(0);
  });
});

describe("the owner's pages", () => {
  it("open only for the configured owner with a valid Cloudflare Access token", async () => {
    expect((await gateway("/admin")).status).toBe(401);
    expect((await asOwner("/admin", {}, { email: "someone@example.com" })).status).toBe(403);
    expect((await asOwner("/admin", {}, { aud: ["another-app"] })).status).toBe(401);
    expect((await asOwner("/admin", {}, { exp: Math.floor(Date.now() / 1000) - 5 })).status).toBe(401);
    const forged = (await accessJwt()).replace(/\.[^.]+$/, ".AAAA");
    expect((await gateway("/admin", { headers: { "cf-access-jwt-assertion": forged } })).status).toBe(401);
    expect((await asOwner("/admin")).status).toBe(200);
  });

  it("add a passkey only with an existing one, so whatever drives the browser cannot add its own", async () => {
    const intruder = await SoftAuthenticator.create();
    const refused = await registerPasskey(intruder, "intruder");
    expect(refused.body.authorize).toBe(true);
    expect((await registerPasskey(intruder, "intruder", intruder)).status).toBe(400);
    const phone = await SoftAuthenticator.create();
    expect((await registerPasskey(phone, "iPhone", owner)).status).toBe(200);
    expect(((await book().passkeys()) as { name: string }[]).map((k) => k.name)).toEqual(["MacBook", "iPhone"]);
  });

  it("refuse a decision posted from another origin", async () => {
    const { ticket } = (await (await call("search-volume", VOLUME, token)).json()) as { ticket: string };
    const crossSite = await gateway(`/approve/${ticket}/options`, { method: "POST", body: JSON.stringify({ decision: "deny" }), headers: { "content-type": "application/json" } });
    expect(crossSite.status).toBe(403);
    expect((await book().ticket(ticket))!.status).toBe("pending");
  });
});
