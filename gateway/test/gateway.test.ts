import { applyD1Migrations, env, reset } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FORBIDDEN, PERMISSIONS, pkcs8 } from "../src/github";
import { SoftAuthenticator } from "./authenticator";

const ORIGIN = "https://gw.example.com";
const TEAM = "team.cloudflareaccess.com";
const VOLUME = { location_code: 2158, language_code: "zh_TW", keywords: ["線上課程平台", "開課平台"] };

type Call = { url: string; init?: RequestInit; body?: string };
let calls: Call[] = [];
let upstream: (url: string, body?: string) => Response;
let google: (url: string, init?: RequestInit) => Response;
let github: (url: string, init?: RequestInit) => Response;
let appKeyPem: string;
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
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)) as ArrayBuffer);
  appKeyPem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs8)).replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`;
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
  github = (url) => {
    throw new Error(`unmocked GitHub request ${url}`);
  };
  (env as { GITHUB_APP_PRIVATE_KEY?: string }).GITHUB_APP_PRIVATE_KEY = appKeyPem;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url, init, body });
    if (url === `https://${TEAM}/cdn-cgi/access/certs`) return new Response(JSON.stringify({ keys: [jwk] }));
    if (url.startsWith("https://ntfy.sh/")) return new Response("{}");
    if (url.startsWith("https://api.dataforseo.com/v3/")) return upstream(url, body);
    if (/^https:\/\/([a-z0-9]+\.)?googleapis\.com\//.test(url)) return google(url, init);
    if (/google/.test(url)) throw new Error(`unmocked Google request ${url}`);
    if (url.startsWith("https://api.github.com/")) return github(url, init);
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

describe("GitHub installation tokens", () => {
  // `github` plays api.github.com through `hub`: which repositories have the App installed, each repository's active rules
  // on main, whether the App can bypass its ruleset, and the expiry of the next token it mints. `gated()` returns the
  // rules of a repository that ran setup; each test changes one thing about it. Repository names differ per test, because
  // the gateway's token cache lives as long as the isolate.
  type Rule = { type: string; ruleset_id: number; parameters?: Record<string, unknown> };
  const gated = (id = 1): Rule[] => [
    { type: "deletion", ruleset_id: id },
    { type: "non_fast_forward", ruleset_id: id },
    { type: "pull_request", ruleset_id: id, parameters: { allowed_merge_methods: ["squash"], required_review_thread_resolution: true } },
    {
      type: "required_status_checks",
      ruleset_id: id,
      parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: "test" }, { context: "land/policy", integration_id: 15368 }] },
    },
  ];
  let hub: {
    installed: Set<string>;
    rules: Map<string, Rule[]>;
    ruleset?: { enforcement: string; rules?: Rule[]; conditions?: unknown };
    ids: Map<string, number>;
    bypass: string;
    expiresIn: number;
    expires?: Partial<Record<"read" | "write", number>>;
    minted: number;
    grants?: Record<string, string>;
  };
  const idOf = (slug: string) => hub.ids.get(slug) ?? 100;
  const ghCalls = () => calls.filter((c) => c.url.startsWith("https://api.github.com/")).map((c) => `${c.init?.method ?? "GET"} ${c.url.slice(22)}`);
  const mint = (body: unknown, bearer = token, headers: Record<string, string> = {}) =>
    gateway("/v1/github/installation-token", {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const answer = async (response: Response) => ({ status: response.status, body: (await response.json()) as Record<string, any> });

  beforeEach(() => {
    hub = { installed: new Set(), rules: new Map(), ids: new Map(), bypass: "never", expiresIn: 3600_000, minted: 0 };
    github = (url, init) => {
      const path = url.slice("https://api.github.com".length);
      let m: RegExpExecArray | null;
      if (path === "/app") return new Response(JSON.stringify({ slug: "cychien-land" }));
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(path))) {
        return hub.installed.has(m[1]) ? new Response(JSON.stringify({ id: 7, app_slug: "cychien-land" })) : new Response('{"message":"Not Found"}', { status: 404 });
      }
      if (path === "/app/installations/7/access_tokens" && init?.method === "POST") {
        const asked = JSON.parse(String(init.body)) as { repositories?: string[]; repository_ids?: number[]; permissions: Record<string, string> };
        hub.minted += 1;
        const kind = asked.permissions.contents === "write" ? "write" : "read";
        return new Response(
          JSON.stringify({
            token: `ghs_${kind}_${hub.minted}`,
            expires_at: new Date(Date.now() + (hub.expires?.[kind] ?? hub.expiresIn)).toISOString(),
            permissions: hub.grants ?? asked.permissions,
            repositories: [{ id: asked.repository_ids ? asked.repository_ids[0] : idOf(`cychien/${asked.repositories![0]}`) }],
          }),
          { status: 201 },
        );
      }
      if ((m = /^\/repos\/([^/]+\/[^/]+)$/.exec(path))) return new Response(JSON.stringify({ id: idOf(m[1]), default_branch: "main" }));
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/rules\/branches\/main\?per_page=100$/.exec(path))) return new Response(JSON.stringify(hub.rules.get(m[1]) ?? []));
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/rulesets\/(\d+)$/.exec(path))) {
        const own = (hub.rules.get(m[1]) ?? []).filter((rule) => rule.ruleset_id === Number(m![2])).map(({ type, parameters }) => ({ type, parameters }));
        return new Response(
          JSON.stringify({
            id: Number(m[2]),
            name: "land",
            enforcement: hub.ruleset?.enforcement ?? "active",
            conditions: hub.ruleset?.conditions ?? { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
            rules: hub.ruleset?.rules ?? own,
            current_user_can_bypass: hub.bypass,
          }),
        );
      }
      throw new Error(`unmocked GitHub request ${path}`);
    };
  });

  const setUp = (repo: string, rules: Rule[] = gated()) => {
    hub.installed.add(repo);
    hub.rules.set(repo, rules);
  };

  it("needs a machine token", async () => {
    expect((await mint({ repo: "cychien/site", access: "read" }, "sg_wrong")).status).toBe(401);
    expect(ghCalls()).toEqual([]);
  });

  it("mints a read token for one repository with the read permission set, signed in with an RS256 App JWT", async () => {
    setUp("cychien/read-1");
    const response = await mint({ repo: "cychien/read-1", access: "read" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { status, body } = await answer(response);
    expect(status).toBe(200);
    expect(body).toEqual({
      token: "ghs_read_1",
      expires_at: expect.any(String),
      bot: "cychien-land[bot]",
      repo: "cychien/read-1",
      access: "read",
      permissions: { metadata: "read", contents: "read", pull_requests: "read", checks: "read", statuses: "read", actions: "read" },
    });
    expect(ghCalls()).toEqual(["GET /repos/cychien/read-1/installation", "POST /app/installations/7/access_tokens"]);
    const sent = calls.filter((c) => c.url.startsWith("https://api.github.com/"));
    expect(JSON.parse(sent[1].body!)).toEqual({ repositories: ["read-1"], permissions: body.permissions });
    const jwt = String((sent[0].init!.headers as Record<string, string>).authorization).replace("Bearer ", "");
    const [head, claims, signature] = jwt.split(".");
    const decode = (part: string) => JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
    expect(decode(head)).toEqual({ alg: "RS256", typ: "JWT" });
    const payload = decode(claims) as { iat: number; exp: number; iss: string };
    expect(payload.iss).toBe("424242");
    expect(payload.exp - payload.iat).toBe(600);
    expect(Math.abs(payload.iat + 60 - Date.now() / 1000)).toBeLessThan(5);
    const raw = Uint8Array.from(atob(signature.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", keyPair.publicKey, raw, new TextEncoder().encode(`${head}.${claims}`))).toBe(true);
  });

  it("serves a bound Worker the same token and refusals as the public route, through the GatewayRpc entrypoint", async () => {
    const rpc = (exports as unknown as { GatewayRpc: import("../src/contract").GatewayContract }).GatewayRpc;
    setUp("cychien/rpc-1");
    const minted = await rpc.installationToken("cychien/rpc-1", "write", "relay");
    expect(minted).toMatchObject({ bot: "cychien-land[bot]", repo: "cychien/rpc-1", access: "write" });
    expect("token" in minted && minted.token.startsWith("ghs_write_")).toBe(true);
    setUp("cychien/rpc-2", gated().filter((rule) => rule.type !== "required_status_checks"));
    expect(await rpc.installationToken("cychien/rpc-2", "write", "relay")).toMatchObject({ status: 409, error: "not_gated" });
    expect(await rpc.installationToken("cychien/rpc-1/extra", "read", "relay")).toMatchObject({ status: 400, error: "invalid_params" });
    expect(await rpc.installationToken("cychien/rpc-1", "admin" as never, "relay")).toMatchObject({ status: 400, error: "invalid_params" });
  });

  it("names a machine by its token over RPC, and nothing for a token it never issued or revoked", async () => {
    const rpc = (exports as unknown as { GatewayRpc: import("../src/contract").GatewayContract }).GatewayRpc;
    expect(await rpc.machineToken(token)).toBe("laptop");
    expect(await rpc.machineToken("sg_never_issued")).toBeNull();
    expect(await rpc.machineToken("")).toBeNull();
    await book().revokeToken("laptop");
    expect(await rpc.machineToken(token)).toBeNull();
  });

  it("mints a write token only for a repository whose default branch requires land/policy, strict, squash only, unbypassable", async () => {
    setUp("cychien/write-1");
    const { status, body } = await answer(await mint({ repo: "cychien/write-1", access: "write" }));
    expect(status).toBe(200);
    expect(body).toMatchObject({
      token: "ghs_write_2",
      access: "write",
      permissions: { metadata: "read", contents: "write", pull_requests: "write", issues: "write", checks: "read", statuses: "read", actions: "read" },
    });
    expect(ghCalls()).toEqual([
      "GET /repos/cychien/write-1/installation",
      "POST /app/installations/7/access_tokens",
      "GET /repos/cychien/write-1",
      "GET /repos/cychien/write-1/rules/branches/main?per_page=100",
      "GET /repos/cychien/write-1/rulesets/1",
      "POST /app/installations/7/access_tokens",
    ]);
    const gateCalls = calls.filter((c) => /\/repos\/cychien\/write-1(\/rules|\/rulesets|$)/.test(c.url));
    expect(gateCalls.map((c) => (c.init!.headers as Record<string, string>).authorization)).toEqual(Array(3).fill("Bearer ghs_read_1"));
  });

  it("answers 409 not_gated, and mints no write token, when the ruleset is missing, loose, bypassable, or split", async () => {
    const without = (type: string) => gated().filter((rule) => rule.type !== type);
    const withParams = (type: string, parameters: Record<string, unknown>) =>
      gated().map((rule) => (rule.type === type ? { ...rule, parameters: { ...rule.parameters, ...parameters } } : rule));
    const cases: [string, Rule[], string, string?][] = [
      ["none", [], "no active ruleset applies to main"],
      ["no-checks", without("required_status_checks"), "main does not require land/policy from GitHub Actions"],
      ["loose", withParams("required_status_checks", { strict_required_status_checks_policy: false }), "main does not require branches to be up to date"],
      ["other-source", withParams("required_status_checks", { required_status_checks: [{ context: "land/policy" }] }), "main does not require land/policy from GitHub Actions"],
      ["direct-push", without("pull_request"), "main takes direct pushes"],
      ["merge", withParams("pull_request", { allowed_merge_methods: ["merge", "squash"] }), "main allows merge methods other than squash"],
      ["split", [...gated(1).slice(0, 3), { ...gated(2)[3] }], "main does not require land/policy from GitHub Actions"],
      ["bypass", gated(), "the land App can bypass ruleset land", "always"],
    ];
    for (const [name, rules, reason, bypass] of cases) {
      calls = [];
      hub.bypass = bypass ?? "never";
      setUp(`cychien/ungated-${name}`, rules);
      const { status, body } = await answer(await mint({ repo: `cychien/ungated-${name}`, access: "write" }));
      expect([name, status, body]).toEqual([
        name,
        409,
        { error: "not_gated", message: `No write token for cychien/ungated-${name}: ${reason}. Run land.py setup there first.` },
      ]);
      expect(ghCalls().filter((c) => c.startsWith("POST"))).toEqual(["POST /app/installations/7/access_tokens"]);
    }
  });

  it("checks the gate on every write request, so a ruleset turned off stops the cached write token", async () => {
    setUp("cychien/flip");
    expect((await mint({ repo: "cychien/flip", access: "write" })).status).toBe(200);
    calls = [];
    expect((await answer(await mint({ repo: "cychien/flip", access: "write" }))).body.token).toBe("ghs_write_2");
    expect(ghCalls()).toEqual(["GET /repos/cychien/flip", "GET /repos/cychien/flip/rules/branches/main?per_page=100", "GET /repos/cychien/flip/rulesets/1"]);
    hub.rules.set("cychien/flip", []);
    const { status, body } = await answer(await mint({ repo: "cychien/flip", access: "write" }));
    expect([status, body.error, body.token]).toEqual([409, "not_gated", undefined]);
  });

  it("reads the ruleset again on its own and refuses one disabled or loosened since the branch rules were read", async () => {
    setUp("cychien/race-off");
    hub.ruleset = { enforcement: "disabled" };
    expect((await answer(await mint({ repo: "cychien/race-off", access: "write" }))).body.message).toBe(
      "No write token for cychien/race-off: ruleset land is disabled. Run land.py setup there first.",
    );
    setUp("cychien/race-loose");
    hub.ruleset = { enforcement: "active", rules: gated().filter((rule) => rule.type !== "required_status_checks") };
    expect((await answer(await mint({ repo: "cychien/race-loose", access: "write" }))).body.message).toBe(
      "No write token for cychien/race-loose: main does not require land/policy from GitHub Actions. Run land.py setup there first.",
    );
    expect(ghCalls().filter((c) => c.startsWith("POST"))).toEqual(["POST /app/installations/7/access_tokens", "POST /app/installations/7/access_tokens"]);
    const conditions: [string, unknown, string | null][] = [
      ["staging", { ref_name: { include: ["refs/heads/staging"], exclude: [] } }, "ruleset land does not target main"],
      ["excluded", { ref_name: { include: ["~ALL"], exclude: ["~DEFAULT_BRANCH"] } }, "ruleset land does not target main"],
      ["none", {}, "ruleset land does not target main"],
      ["pattern", { ref_name: { include: ["refs/heads/ma*"], exclude: ["refs/heads/release/**"] } }, null],
      ["named", { ref_name: { include: ["refs/heads/main"], exclude: [] } }, null],
    ];
    for (const [name, ruleConditions, reason] of conditions) {
      setUp(`cychien/cond-${name}`);
      hub.ruleset = { enforcement: "active", conditions: ruleConditions };
      const { status, body } = await answer(await mint({ repo: `cychien/cond-${name}`, access: "write" }));
      expect([name, status, body.message ?? null]).toEqual([
        name,
        reason ? 409 : 200,
        reason ? `No write token for cychien/cond-${name}: ${reason}. Run land.py setup there first.` : null,
      ]);
    }
  });

  it("mints the write token by the repository id the gate verified, never by name", async () => {
    setUp("cychien/by-id");
    hub.ids.set("cychien/by-id", 31);
    expect((await mint({ repo: "cychien/by-id", access: "write" })).status).toBe(200);
    const asked = calls.filter((c) => c.url.endsWith("/access_tokens")).map((c) => JSON.parse(c.body!));
    expect(asked.map((body) => body.repository_ids ?? body.repositories)).toEqual([["by-id"], [31]]);
  });

  it("never hands out a cached write token minted for the repository a renamed slug used to name", async () => {
    setUp("cychien/renamed");
    hub.ids.set("cychien/renamed", 1);
    hub.expires = { read: 4 * 60_000, write: 3600_000 };
    expect((await answer(await mint({ repo: "cychien/renamed", access: "write" }))).body.token).toBe("ghs_write_2");
    hub.ids.set("cychien/renamed", 2);
    expect((await answer(await mint({ repo: "cychien/renamed", access: "write" }))).body.token).toBe("ghs_write_4");
    expect((await answer(await mint({ repo: "cychien/renamed", access: "write" }))).body.token).toBe("ghs_write_4");
    expect(hub.minted).toBe(5);
  });

  it("answers 404 not_installed with the install link for a repository the owner did not install the App on", async () => {
    const { status, body } = await answer(await mint({ repo: "cychien/elsewhere", access: "write" }));
    expect([status, body]).toEqual([
      404,
      { error: "not_installed", message: "The land App is not installed on cychien/elsewhere; install it at https://github.com/apps/cychien-land/installations/new." },
    ]);
    expect(ghCalls()).toEqual(["GET /repos/cychien/elsewhere/installation", "GET /app"]);
  });

  it("refuses a request that names permissions, repositories, or any key but repo and access", async () => {
    const bad: [unknown, string][] = [
      [{ repo: "cychien/site", access: "write", permissions: { administration: "write" } }, "Unknown field permissions: the route takes only repo and access."],
      [{ repo: "cychien/site", access: "read", repositories: ["other"] }, "Unknown field repositories: the route takes only repo and access."],
      [{ repo: "cychien/site,cychien/other", access: "read" }, "repo must be one GitHub repository as <owner>/<name>."],
      [{ repo: "cychien/site/extra", access: "read" }, "repo must be one GitHub repository as <owner>/<name>."],
      [{ repo: "cychien/..", access: "read" }, "repo must be one GitHub repository as <owner>/<name>."],
      [{ repo: "cychien/site", access: "admin" }, 'access must be "read" or "write".'],
      [["cychien/site", "read"], 'The body must be {"repo": "<owner>/<name>", "access": "read" | "write"}.'],
    ];
    for (const [body, message] of bad) expect(await answer(await mint(body))).toEqual({ status: 400, body: { error: "invalid_params", message } });
    expect((await answer(await mint("not json"))).body.error).toBe("invalid_json");
    expect(ghCalls()).toEqual([]);
  });

  it("asks GitHub for exactly one repository and never for checks, statuses, actions, workflows, or administration at write level", async () => {
    for (const [access, permissions] of Object.entries(PERMISSIONS)) {
      for (const scope of FORBIDDEN) expect([access, scope, permissions[scope] === "write"]).toEqual([access, scope, false]);
      expect([access, "workflows" in permissions, "administration" in permissions]).toEqual([access, false, false]);
    }
    setUp("cychien/scope");
    await mint({ repo: "cychien/scope", access: "write" });
    const asked = calls.filter((c) => c.url.endsWith("/access_tokens")).map((c) => JSON.parse(c.body!));
    expect(asked).toEqual([
      { repositories: ["scope"], permissions: PERMISSIONS.read },
      { repository_ids: [100], permissions: PERMISSIONS.write },
    ]);
  });

  it("refuses a token GitHub granted beyond the permission set it was asked for", async () => {
    setUp("cychien/greedy");
    hub.grants = { ...PERMISSIONS.read, administration: "write" };
    expect(await answer(await mint({ repo: "cychien/greedy", access: "read" }))).toEqual({
      status: 502,
      body: { error: "upstream_error", message: "GitHub granted more than asked: administration write" },
    });
  });

  it("reuses a token until five minutes before it expires, then mints again", async () => {
    setUp("cychien/long");
    await mint({ repo: "cychien/long", access: "read" });
    expect((await answer(await mint({ repo: "cychien/long", access: "read" }))).body.token).toBe("ghs_read_1");
    setUp("cychien/short");
    hub.expiresIn = 4 * 60_000;
    await mint({ repo: "cychien/short", access: "read" });
    expect((await answer(await mint({ repo: "cychien/short", access: "read" }))).body.token).toBe("ghs_read_3");
    expect(hub.minted).toBe(3);
  });

  it("answers 503 until the owner gives it the App's id and key", async () => {
    (env as { GITHUB_APP_PRIVATE_KEY?: string }).GITHUB_APP_PRIVATE_KEY = undefined;
    expect(await answer(await mint({ repo: "cychien/site", access: "read" }))).toEqual({
      status: 503,
      body: { error: "not_configured", message: "The gateway has no GitHub App; set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY." },
    });
    expect(ghCalls()).toEqual([]);
  });

  it("accepts the App key as GitHub downloads it (PKCS#1) and as PKCS#8", async () => {
    const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)) as ArrayBuffer);
    const pkcs1 = der.slice(26);
    const pem = (label: string, bytes: Uint8Array) => `-----BEGIN ${label}-----\n${btoa(String.fromCharCode(...bytes)).replace(/(.{64})/g, "$1\n")}\n-----END ${label}-----\n`;
    expect(pkcs8(pem("RSA PRIVATE KEY", pkcs1))).toEqual(der);
    expect(pkcs8(pem("PRIVATE KEY", der))).toEqual(der);
    expect(pkcs8(pem("RSA PRIVATE KEY", pkcs1).replace(/\n/g, "\\n"))).toEqual(der);
    (env as { GITHUB_APP_PRIVATE_KEY?: string }).GITHUB_APP_PRIVATE_KEY = pem("RSA PRIVATE KEY", pkcs1);
    setUp("cychien/pkcs1");
    expect((await mint({ repo: "cychien/pkcs1", access: "read" })).status).toBe(200);
  });

  it("answers 502 when GitHub fails, with GitHub's status and error message only", async () => {
    setUp("cychien/down");
    const healthy = github;
    github = (url, init) => {
      if (url.endsWith("/access_tokens")) return new Response(JSON.stringify({ message: "Server Error", token: "ghs_leak" }), { status: 500 });
      return healthy(url, init);
    };
    expect(await answer(await mint({ repo: "cychien/down", access: "read" }))).toEqual({
      status: 502,
      body: { error: "upstream_error", message: "read token: GitHub answered 500: Server Error" },
    });
    github = () => {
      throw new Error("connection reset");
    };
    expect(await answer(await mint({ repo: "cychien/down", access: "read" }))).toEqual({
      status: 502,
      body: { error: "upstream_unreachable", message: "GitHub did not answer: connection reset" },
    });
  });

  it("keeps the token and the App key out of the telemetry row, the log line, and every error message", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void logged.push(String(line)));
    setUp("cychien/quiet");
    const read = await answer(await mint({ repo: "cychien/quiet", access: "read" }));
    hub.rules.set("cychien/quiet", []);
    const refused = await answer(await mint({ repo: "cychien/quiet", access: "write" }));
    expect(read.body.token).toBe("ghs_read_1");
    const rows = JSON.stringify((await env.TELEMETRY.prepare("SELECT * FROM events WHERE event = 'gateway.call'").all()).results);
    const keyBody = appKeyPem.split("\n")[1];
    for (const text of [rows, logged.join("\n"), JSON.stringify(refused.body)]) {
      expect(text.includes("ghs_")).toBe(false);
      expect(text.includes(keyBody)).toBe(false);
    }
    expect(logged.map((line) => JSON.parse(line)).filter((line) => line["event.name"] === "gateway.github_token")).toEqual([
      expect.objectContaining({ "github.repository": "cychien/quiet", "github.access": "read", "gateway.ok": true, "gateway.error": null }),
      expect.objectContaining({ "github.repository": "cychien/quiet", "github.access": "write", "gateway.ok": false, "gateway.error": "not_gated" }),
    ]);
  });

  it("records the call under the session that made it, with the repository as its subject", async () => {
    setUp("cychien/seen");
    await mint({ repo: "cychien/seen", access: "read" }, token, { "x-skills-session": "s-7", "x-skills-agent": "codex" });
    await mint({ repo: "cychien/unseen", access: "write" });
    const rows = (await env.TELEMETRY.prepare("SELECT * FROM events WHERE event = 'gateway.call' ORDER BY id").all<Record<string, any>>()).results;
    expect(rows.map((r) => [r.tool, r.session, r.agent, r.machine, r.success, r.cost_usd])).toEqual([
      ["installation-token.read", "s-7", "codex", "laptop", 1, 0],
      ["installation-token.write", null, null, "laptop", 0, 0],
    ]);
    expect(rows.map((r) => JSON.parse(r.attrs))).toEqual([
      { provider: "github", via: "free", estimate_usd: 0, status: 200, subject: "cychien/seen" },
      { provider: "github", via: "free", estimate_usd: 0, status: 404, subject: "cychien/unseen" },
    ]);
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
