import { betaRuns, setBeta } from "../src/directory";
import { applyD1Migrations, createExecutionContext, env, reset, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { origin, runMeteredCall } from "../src/call";
import { FORBIDDEN, PERMISSIONS, SETUP_PERMISSIONS, isSpritePreview, pkcs8 } from "../src/github";
import type { CallRecord, MessageCount } from "../../telemetry/src/contract";
import type { CallOutcome, GatewayContract, Notice, OnBehalf } from "../src/contract";
import type { Env as GatewayEnv } from "../src/env";
import { grantCovers, ledger } from "../src/ledger";
import { machinePool } from "../src/machinepool";
import { announce } from "../src/notices";
import { canonical, dayNumber, dayStart, sha256, unauthorized } from "../src/util";
import worker from "../src/index";
import { SoftAuthenticator } from "./authenticator";
import { FakeHub } from "./fakehub";
import nacl from "tweetnacl";
import { blake2b } from "@noble/hashes/blake2.js";
import { type AccountId, accountId } from "../src/identity";

const ORIGIN = "https://gw.example.com";
const TEAM = "team.cloudflareaccess.com";
const VOLUME = { location_code: 2158, language_code: "zh_TW", keywords: ["線上課程平台", "開課平台"] };

type Call = { url: string; init?: RequestInit; body?: string };
let calls: Call[] = [];
/** Every notice the gateway sent chat. */
let told: Notice[] = [];
let upstream: (url: string, body?: string) => Response;
let github: (url: string, init?: RequestInit) => Response;
let sprites: (url: string, init?: RequestInit) => Response;
let appKeyPem: string;
let keyPair: CryptoKeyPair;
let jwk: JsonWebKey & { kid: string };
const realFetch = globalThis.fetch;

type Forwarded = { machine: string; contentType: string; authorization: string | null; body: string };
const telemetry = env.TELEMETRY as unknown as { seen(): Promise<{ calls: CallRecord[]; forwarded: Forwarded[] }>; reset(): Promise<void>; setMessages(account: AccountId, counts: MessageCount[] | "down"): Promise<void> };

function book() {
  return env.LEDGER.get(env.LEDGER.idFromName("ledger"));
}

function gateway(path: string, init: RequestInit = {}) {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
}

async function metered(operation: string, task: Record<string, unknown>, who: OnBehalf, caller: "tools" | "http", redeem: string | null, request: Request | null = null) {
  const ctx = createExecutionContext();
  const outcome = await runMeteredCall(env, ctx, origin(env, request), who, caller, redeem, {
    operation, task, vouched: false, provider: "fixture", label: "Fixture", detail: operation,
    price: operation === "user-data" ? 0 : 0.09,
    async send() {
      const response = await fetch("https://metered.example/" + operation, { method: "POST", body: JSON.stringify(task) });
      const body = await response.json<{ status_code: number; cost: number }>();
      return { body, status: response.status, ok: response.ok && body.status_code === 20000, chargedUsd: body.cost };
    },
  });
  await waitOnExecutionContext(ctx);
  return outcome;
}

async function call(operation: string, task: Record<string, unknown>, token: string, runToken?: string, session: string | null = null, agent: string | null = null) {
  const machine = await book().tokenName(token);
  if (!machine) return unauthorized();
  const who = { machine, credential: await sha256(token), runToken: runToken ?? null, session, agent };
  const answer = await metered(operation, task, who, "http", null, new Request("https://gateway.someone.workers.dev/"));
  switch (answer.kind) {
    case "done":
      return Response.json(answer.body, { status: answer.status, headers: { "x-gateway-via": answer.via } });
    case "held":
      return Response.json({ ...answer, approve_url: answer.approveUrl, price_usd: answer.priceUsd }, { status: 402 });
    case "denied":
      return Response.json({ error: "denied", ticket: answer.ticket }, { status: 403 });
    case "uncertain":
      return Response.json({ error: "upstream_uncertain", charge: answer.charge, operation, estimate_usd: answer.estimateUsd, message: answer.message }, { status: 424 });
    case "refused":
      throw new Error(answer.message);
  }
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
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  await telemetry.reset();
  calls = [];
  upstream = () => ok(0.075);
  github = (url) => {
    throw new Error(`unmocked GitHub request ${url}`);
  };
  sprites = (url) => {
    throw new Error(`unmocked Sprites request ${url}`);
  };
  Object.assign(env, { LAND_GITHUB_APP_ID: "617123", LAND_GITHUB_APP_PRIVATE_KEY: appKeyPem });
  told = [];
  (env as { NOTICES?: unknown }).NOTICES = { notice: async (n: Notice) => void told.push(n) };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url, init, body });
    if (url === `https://${TEAM}/cdn-cgi/access/certs`) return new Response(JSON.stringify({ keys: [jwk] }));
    if (url.startsWith("https://metered.example/")) return upstream(url, body);
    if (/google/.test(url)) throw new Error(`unmocked Google request ${url}`);
    if (url.startsWith("https://api.github.com/")) return github(url, init);
    if (url.startsWith("https://api.sprites.dev/")) return sprites(url, init);
    if (url === "https://token.actions.githubusercontent.com/.well-known/jwks") return new Response(JSON.stringify({ keys: [{ ...jwk, kid: "actions-key" }] }));
    return realFetch(input, init);
  });
  owner = await SoftAuthenticator.create();
  expect((await registerPasskey(owner, "MacBook")).status).toBe(200);
  token = await book().createToken("laptop");
});

afterEach(async () => {
  vi.restoreAllMocks();
  // A call's settle runs under waitUntil; let the ledger take it before its storage is wiped.
  await book().status();
  await reset();
});

const upstreamCalls = () => calls.filter((c) => c.url.startsWith("https://metered.example/"));
/** The approval requests the gateway told chat of, in order; decisions are left out. */
const requests = () => told.filter((n): n is Exclude<Notice, { kind: "decided" }> => n.kind !== "decided");

describe("invites", () => {
  type Mail = { from: { name: string; email: string }; to: string; subject: string; text: string; html: string };
  let mails: Mail[];
  /** What Cloudflare Email Sending answers. */
  let accepts: () => Promise<{ messageId: string }>;

  beforeEach(async () => {
    mails = [];
    accepts = async () => ({ messageId: "<1@example.com>" });
    await setBeta(env as unknown as GatewayEnv, false);
    vi.spyOn(env.EMAIL, "send").mockImplementation(async (mail: unknown) => {
      mails.push(mail as Mail);
      return accepts();
    });
  });

  const page = async () => (await asOwner("/admin")).text();
  /** The invites table's row for one person: its status, its link's code, and the form that mails them. */
  const rowOf = async (email: string) => {
    const row = (await page()).split("<tr>").find((r) => r.startsWith(`<td>${email}<br>`) && r.includes("?invite="))!;
    const [, code] = /\?invite=([A-Z2-7]{12})/.exec(row)!;
    const [, seen] = /name="seen" value="(\d*)"/.exec(row)!;
    const status = row.split("<td>")[2]!.replace("<br>", " | ").replace(/<[^>]+>/g, "").replace(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/g, "<time>");
    return { code: code!, seen: seen!, status, button: /formaction="[^"]+\/mail">([^<]+)</.exec(row)![1]! };
  };
  const waits = (subject: string, email: string, name = email) =>
    env.DIRECTORY.prepare("INSERT INTO waitlist (subject, email, name, joined_at) VALUES (?, ?, ?, 1)").bind(subject, email, name).run();

  const listed = async () => {
    const rows = (await page()).matchAll(/<tr><td>([^<]*)<br><span class="muted">([A-Z2-7]{12})<\/span><\/td><td>([^<]*).*?<\/td><td>(.*?)<\/td>/g);
    return [...rows].map(([, note, code, status, actions]) => [note, /data-link="([^"]+)"/.exec(actions!)?.[1] ?? code, status]);
  };

  it("lets the owner make an invite link for someone, see it used, and revoke an unused one", async () => {
    expect((await gateway("/admin/invites", form({ note: "Dana" }))).status).toBe(401);
    expect(await (await asOwner("/admin/invites", form({ note: " " }))).text()).toContain("Say who the invite is for");
    expect((await asOwner("/admin/invites", form({ note: "Dana" }))).headers.get("location")).toBe(`${ORIGIN}/admin#invites`);
    await asOwner("/admin/invites", form({ note: "Lee" }));
    const rows = await listed();
    expect(rows.map((r) => r[0])).toEqual(["Lee", "Dana"]);
    for (const [, link, status] of rows) {
      expect(link).toMatch(/^https:\/\/app\.example\.com\/\?invite=[A-Z2-7]{12}$/);
      expect(status).toMatch(/^Open until \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    }
    const dana = rows[1]![1]!.slice(-12);
    const lee = rows[0]![1]!.slice(-12);
    await env.DIRECTORY.prepare("INSERT OR IGNORE INTO accounts (id, email, name, created_at) VALUES ('aaaaaaaaaaaaaaaa', 'dana@example.com', 'Dana', 1)").run();
    await env.DIRECTORY.prepare("UPDATE invites SET used_by = 'aaaaaaaaaaaaaaaa', used_at = ? WHERE code = ?").bind(Date.UTC(2026, 11, 20, 9, 30), dana).run();
    expect((await asOwner(`/admin/invites/${dana}/revoke`, form({}))).status).toBe(303);
    expect((await asOwner(`/admin/invites/${lee}/revoke`, form({}))).status).toBe(303);
    expect(await listed()).toEqual([["Lee", lee, "Expired"], ["Dana", dana, "Joined 2026-12-20 09:30 UTC"]]);
  });

  it("ends and starts the beta for the owner alone, and says on /admin what that does", async () => {
    const admin = async () => (await asOwner("/admin")).text();
    await setBeta(env as unknown as GatewayEnv, true);
    expect(await admin()).toContain("Everyone you invite is on Plus and pays nothing: 80 compute hours a month and up to 15 bots, 10 running at once.");
    expect((await gateway("/admin/beta", form({ beta: "off" }))).status).toBe(401);
    expect((await asOwner("/admin/beta", form({ beta: "maybe" }))).status).toBe(400);
    expect(await betaRuns(env as unknown as GatewayEnv)).toBe(true);
    expect((await asOwner("/admin/beta", form({ beta: "off" }))).headers.get("location")).toBe(`${ORIGIN}/admin#beta`);
    expect(await betaRuns(env as unknown as GatewayEnv)).toBe(false);
    expect(await admin()).toContain("Everyone who pays for no plan is on Free: 15 compute hours a month and 3 bots running at once.");
    await asOwner("/admin/beta", form({ beta: "on" }));
    expect(await betaRuns(env as unknown as GatewayEnv)).toBe(true);
    await waits("s-6", "bea@example.com");
    await asOwner("/admin/waitlist", form({ subject: "s-6", do: "invite" }));
    expect(mails[0]!.text).toContain("Plus is free for you during the beta. We’ll keep your place for 14 days.");
    expect(mails[0]!.html).toContain("Plus is free for you during the beta.<br>We’ll keep your place for 14 days.");
  });

  it("lets someone in from the waitlist, and holds the rest once the free places are taken", async () => {
    await waits("s-1", "kim@example.com", "Kim <b>");
    await waits("s-2", "lou@example.com");
    const accounts = (await env.DIRECTORY.prepare("SELECT count(*) AS n FROM accounts WHERE plan = 'free'").first<{ n: number }>())!.n;
    expect((await gateway("/admin/waitlist", form({ subject: "s-1", do: "invite" }))).status).toBe(401);
    expect(await (await asOwner("/admin/places", form({ places: "-3" }))).text()).toContain("Places are a whole number");
    expect((await asOwner("/admin/places", form({ places: String(accounts + 1) }))).headers.get("location")).toBe(`${ORIGIN}/admin#invites`);
    expect(await page()).toContain("Kim &lt;b&gt;");

    expect((await asOwner("/admin/waitlist", form({ subject: "s-1", do: "invite" }))).headers.get("location")).toBe(`${ORIGIN}/admin#waitlist`);
    const full = await page();
    expect(full).toContain(`<strong>${accounts + 1} of ${accounts + 1}</strong> free places taken`);
    expect(full).toContain('value="invite" disabled');
    expect(await (await asOwner("/admin/waitlist", form({ subject: "s-2", do: "invite" }))).text()).toContain("Every place is taken");
    expect(await (await asOwner("/admin/invites", form({ note: "Max" }))).text()).toContain("Every place is taken");

    await asOwner("/admin/waitlist", form({ subject: "s-2", do: "remove" }));
    await asOwner("/admin/places", form({ places: "" }));
    const open = await page();
    expect(open).toContain("No limit on free places");
    expect(open).toContain("Nobody is waiting.");
    expect(mails.map((m) => m.to)).toEqual(["kim@example.com"]);
    expect((await asOwner("/admin/waitlist", form({ subject: "s-2", do: "invite" }))).headers.get("location")).toBe(`${ORIGIN}/admin#waitlist`);
    expect(mails).toHaveLength(1);
  });

  it("emails whoever is let in their link, once however often the button is pressed", async () => {
    await waits("s-3", "o'neil+a&b@example.com");
    await Promise.all([1, 2].map(() => asOwner("/admin/waitlist", form({ subject: "s-3", do: "invite" }))));
    await asOwner("/admin/waitlist", form({ subject: "s-3", do: "invite" }));

    const { code, status, button } = await rowOf("o&#39;neil+a&amp;b@example.com");
    expect([status, button]).toEqual(["Open until <time> | Emailed <time>", "Resend"]);
    expect(mails).toEqual([{ from: { name: "Bucky", email: "no-reply@example.com" }, to: "o'neil+a&b@example.com", subject: "You’re invited to try Bucky", text: expect.any(String), html: expect.any(String) }]);
    expect(mails[0]!.text).toBe(
      `You’re invited to try Bucky\n\nMake bots that each work on a computer of their own. Sign in with Google as o'neil+a&b@example.com to start.\n\nOpen Bucky on the web:\nhttps://app.example.com/?invite=${code}\n\nDownload for Mac:\nhttps://app.example.com/mac\n\nWe’ll keep your place for 14 days.\n\nYou’re getting this email because you joined the waitlist at app.example.com.\n`,
    );
    for (const href of [`https://app.example.com/?invite=${code}`, "https://app.example.com/mac"]) expect(mails[0]!.html).toContain(`href="${href}"`);
    expect(mails[0]!.html).toContain("o&#39;neil+a&amp;b@example.com</strong>");
  });

  it("keeps an invite whose email did not go out, says why, and sends it again when asked", async () => {
    await waits("s-4", "ann@example.com");
    accepts = async () => Promise.reject(Object.assign(new Error("domain <not> ready"), { code: "E_SENDER_DOMAIN_NOT_AVAILABLE" }));
    expect((await asOwner("/admin/waitlist", form({ subject: "s-4", do: "invite" }))).headers.get("location")).toBe(`${ORIGIN}/admin#invites`);
    const failed = await rowOf("ann@example.com");
    expect([failed.status, failed.button]).toEqual(["Open until <time> | Email not sent: domain &lt;not&gt; ready (E_SENDER_DOMAIN_NOT_AVAILABLE)", "Send"]);

    accepts = async () => ({ messageId: "<2@example.com>" });
    const again = `/admin/invites/${failed.code}/mail`;
    expect((await gateway(again, form({ seen: failed.seen }))).status).toBe(401);
    await env.DIRECTORY.prepare("UPDATE invites SET expires_at = ? WHERE code = ?").bind(Date.now() + 60_000, failed.code).run();
    expect((await asOwner(again, form({ seen: failed.seen }))).headers.get("location")).toBe(`${ORIGIN}/admin#invites`);
    await asOwner(again, form({ seen: failed.seen }));
    expect(mails).toHaveLength(2);
    const sent = await rowOf("ann@example.com");
    expect([sent.code, sent.status, sent.button]).toEqual([failed.code, "Open until <time> | Emailed <time>", "Resend"]);
    const { expires_at, mail_at } = (await env.DIRECTORY.prepare("SELECT expires_at, mail_at FROM invites WHERE code = ?").bind(failed.code).first<{ expires_at: number; mail_at: number }>())!;
    expect(expires_at - mail_at).toBe(14 * 24 * 3600_000);

    await asOwner(again, form({ seen: sent.seen }));
    expect(mails).toHaveLength(3);
  });

  it("emails nobody about an invite made by hand, revoked or used", async () => {
    await waits("s-5", "joe@example.com");
    await asOwner("/admin/waitlist", form({ subject: "s-5", do: "invite" }));
    const { code, seen } = await rowOf("joe@example.com");
    await asOwner("/admin/invites", form({ note: "Max" }));
    const byHand = (await listed()).find((r) => r[0] === "Max")![1]!.slice(-12);
    await asOwner(`/admin/invites/${byHand}/mail`, form({ seen: "" }));
    await asOwner(`/admin/invites/${code}/revoke`, form({}));
    await asOwner(`/admin/invites/${code}/mail`, form({ seen }));
    expect(mails).toHaveLength(1);
    expect((await env.DIRECTORY.prepare("SELECT count(*) AS n FROM invites WHERE code = ? AND expires_at > ?").bind(code, Date.now()).first<{ n: number }>())!.n).toBe(0);
  });
});

describe("machine tokens", () => {
  it("refuses a request without a valid token and lists the menu with one", async () => {
    expect((await gateway("/v1/operations")).status).toBe(401);
    expect((await gateway("/v1/operations", { headers: { authorization: "Bearer sg_wrong" } })).status).toBe(401);
    const menu = (await (await gateway("/v1/operations", { headers: { authorization: `Bearer ${token}` } })).json()) as { operations: { name: string }[] };
    expect(menu.operations.map((o) => o.name)).toContain("gmail-search");
  });

  it("stops accepting a token the owner revokes", async () => {
    const created = await (await asOwner("/admin/tokens", form({ name: "desktop" }))).text();
    const desktop = /<code>(sg_[A-Za-z0-9_-]+)<\/code>/.exec(created)![1];
    expect((await gateway("/v1/status", { headers: { authorization: `Bearer ${desktop}` } })).status).toBe(200);
    expect((await asOwner("/admin/tokens/desktop/revoke", form({}))).status).toBe(303);
    expect((await gateway("/v1/status", { headers: { authorization: `Bearer ${desktop}` } })).status).toBe(401);
  });

  it("rejects invalid Workspace tasks and unknown operations before accessing any connector", async () => {
    const who = { machine: "laptop", credential: await sha256(token), session: null, agent: null, runToken: null };
    const rpc = exports.GatewayRpc;
    expect(await rpc.call("gmail-search", { max_results: 101, url: "https://other.example" }, who, "tools", null)).toMatchObject({
      kind: "refused", error: "invalid_params", problems: ["url: not a field of gmail-search", "max_results: must be an integer from 1 to 100"],
    });
    expect(await rpc.call("gmail-send", {}, who, "tools", null)).toMatchObject({ kind: "refused", error: "invalid_params" });
    expect(await rpc.call("everything", {}, who, "tools", null)).toMatchObject({ kind: "refused", error: "unknown_operation" });
    expect(await rpc.call("gmail-search", {}, who, "tools", null)).toMatchObject({ kind: "refused", error: "not_connected" });
    expect(await book().audit()).toEqual([]);
  });
});

describe("per-call approval", () => {
  it("points a held call's approve link at the gateway's own origin, even for a caller that reached another host", async () => {
    const held = await call("search-volume", VOLUME, token);
    const { ticket, approve_url } = (await held.json()) as { ticket: string; approve_url: string };
    expect(approve_url).toBe(`${ORIGIN}/approve/${ticket}`);
    await vi.waitFor(() => expect(requests()).toMatchObject([{ kind: "ticket", ticket, approveUrl: `${ORIGIN}/approve/${ticket}` }]));
  });

  it("holds every paid call until the owner approves it with a passkey, then runs it once with the request the gateway builds", async () => {
    const held = await call("search-volume", VOLUME, token);
    expect(held.status).toBe(402);
    const ticket = (await held.json()) as { ticket: string; approve_url: string; price_usd: number; message: string };
    expect(ticket.price_usd).toBeCloseTo(0.09);
    expect(ticket.approve_url).toBe(`${ORIGIN}/approve/${ticket.ticket}`);
    expect(ticket.message).toBe(`Needs the user's approval. The user approves this one call ($0.09) on its card in their chat app, or at ${ORIGIN}/approve/${ticket.ticket}; then rerun the same request.`);
    await vi.waitFor(() => expect(requests()).toHaveLength(1));
    expect(requests()[0]).toMatchObject({ kind: "ticket", ticket: ticket.ticket, approveUrl: ticket.approve_url });
    expect(((await (await call("search-volume", VOLUME, token)).json()) as { ticket: string }).ticket).toBe(ticket.ticket);
    await vi.waitFor(() => expect(requests().map((n) => (n as { ticket: string }).ticket)).toEqual([ticket.ticket, ticket.ticket]));

    const page = await (await gateway(`/approve/${ticket.ticket}`)).text();
    expect(page).toContain("Approve $0.09 with passkey");
    expect((await approve(ticket.ticket, owner)).body).toEqual({ next: `/approve/${ticket.ticket}` });

    const ran = await call("search-volume", VOLUME, token);
    expect(ran.status).toBe(200);
    expect(ran.headers.get("x-gateway-via")).toBe("ticket");
    const [sent] = upstreamCalls();
    expect(sent.url).toBe("https://metered.example/search-volume");
    expect(JSON.parse(sent.body!)).toEqual(VOLUME);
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
    expect(requests()).toHaveLength(1);
    expect(upstreamCalls()).toHaveLength(0);
  });

  it("runs free operations without asking and charges nothing for a failed call", async () => {
    upstream = (url) => (url.endsWith("/user-data") ? ok(0) : new Response(JSON.stringify({ status_code: 40501, cost: 0 })));
    expect((await call("user-data", {}, token)).status).toBe(200);
    const { ticket } = (await (await call("search-volume", VOLUME, token)).json()) as { ticket: string };
    await approve(ticket, owner);
    expect((await call("search-volume", VOLUME, token)).status).toBe(200);
    expect((await book().status()).spent_usd).toBe(0);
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

  it("never gives a legacy machine or the relay a token from the multi-tenant GitHub App", async () => {
    setUp("customer/private");
    const rpc = exports.GatewayRpc;
    Object.assign(env, { GITHUB_APP_PRIVATE_KEY: appKeyPem, LAND_GITHUB_APP_ID: undefined, LAND_GITHUB_APP_PRIVATE_KEY: undefined });
    expect((await mint({ repo: "customer/private", access: "read" })).status).toBe(503);
    expect(await rpc.installationToken("customer/private", "read", "relay")).toMatchObject({ error: "not_configured" });
    Object.assign(env, { LAND_GITHUB_APP_ID: env.GITHUB_APP_ID, LAND_GITHUB_APP_PRIVATE_KEY: "different" });
    expect((await mint({ repo: "customer/private", access: "read" })).status).toBe(503);
    Object.assign(env, { LAND_GITHUB_APP_ID: "617123", LAND_GITHUB_APP_PRIVATE_KEY: appKeyPem });
    expect((await mint({ repo: "customer/private", access: "read" })).status).toBe(503);
    Object.assign(env, { GITHUB_APP_PRIVATE_KEY: undefined });
    expect(ghCalls()).toEqual([]);
  });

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
    expect(payload.iss).toBe("617123");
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
      expect([access, "workflows" in permissions, "administration" in permissions, "deployments" in permissions])
        .toEqual([access, false, false, false]);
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
    (env as { LAND_GITHUB_APP_PRIVATE_KEY?: string }).LAND_GITHUB_APP_PRIVATE_KEY = undefined;
    expect(await answer(await mint({ repo: "cychien/site", access: "read" }))).toEqual({
      status: 503,
      body: { error: "not_configured", message: "Legacy land requires its own GitHub App." },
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
    (env as { LAND_GITHUB_APP_PRIVATE_KEY?: string }).LAND_GITHUB_APP_PRIVATE_KEY = pem("RSA PRIVATE KEY", pkcs1);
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
    await vi.waitFor(async () => expect((await telemetry.seen()).calls).toHaveLength(2));
    const rows = JSON.stringify((await telemetry.seen()).calls);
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
    await mint({ repo: "cychien/seen", access: "read" }, token, { "x-bot-session": "s-7", "x-bot-agent": "codex" });
    await mint({ repo: "cychien/unseen", access: "write" });
    await vi.waitFor(async () => expect((await telemetry.seen()).calls).toHaveLength(2));
    const shared = { account: "owner", bot: "laptop", provider: "github", via: "free", estimateUsd: 0, chargedUsd: null, started: expect.any(Number) };
    expect((await telemetry.seen()).calls).toEqual([
      { ...shared, operation: "installation-token.read", session: "s-7", agent: "codex", machine: "laptop", ok: true, status: 200, subject: "cychien/seen" },
      { ...shared, operation: "installation-token.write", session: null, agent: null, machine: "laptop", ok: false, status: 404, subject: "cychien/unseen" },
    ]);
  });
  describe("preview/boot reports", () => {
    const HEAD = "a".repeat(40);
    const urlOf = (repo: string) => `https://${repo.split("/")[1]}-pr-12--project-site--default--bot-979.sprites.app/pricing`;
    let pull: { state: string; head: { sha: string } };
    let runs: { token: string; body: Record<string, unknown> }[];
    const report = (body: unknown, bearer = token) =>
      gateway("/v1/github/preview-boot", {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const ready = (repo: string, extra: Record<string, unknown> = {}) => ({
      repo, pr: 12, head: HEAD, outcome: "ready", key: "0123456789abcdef", url: urlOf(repo), summary: "booted and photographed", ...extra,
    });

    beforeEach(() => {
      (env as { SPRITES_ORG?: string }).SPRITES_ORG = "bot-979";
      pull = { state: "open", head: { sha: HEAD } };
      runs = [];
      const hubFetch = github;
      github = (url, init) => {
        const path = url.slice("https://api.github.com".length);
        if (/^\/repos\/[^/]+\/[^/]+\/pulls\/12$/.test(path)) return new Response(JSON.stringify(pull));
        if (/^\/repos\/[^/]+\/[^/]+\/check-runs$/.test(path) && init?.method === "POST") {
          const bearer = new Headers(init.headers).get("authorization")!.slice("Bearer ".length);
          runs.push({ token: bearer, body: JSON.parse(String(init.body)) });
          return new Response(JSON.stringify({ id: 900 + runs.length }), { status: 201 });
        }
        return hubFetch(url, init);
      };
    });
    afterEach(() => delete (env as { SPRITES_ORG?: string }).SPRITES_ORG);

    it("writes preview/boot as the land App with a check-write token minted for that one report", async () => {
      setUp("cychien/boot-1");
      expect(await answer(await report(ready("cychien/boot-1")))).toEqual({ status: 200, body: { check_run: 901 } });
      expect(runs).toEqual([{
        token: expect.stringMatching(/^ghs_read_\d+$/),
        body: {
          name: "preview/boot", head_sha: HEAD, status: "completed", conclusion: "success",
          external_id: "land-boot/v1/ready/0123456789abcdef", details_url: urlOf("cychien/boot-1"),
          output: { title: "The preview is ready", summary: "booted and photographed" },
        },
      }]);
      const asked = calls.filter((c) => c.url.endsWith("/access_tokens")).map((c) => JSON.parse(String(c.init!.body)).permissions);
      expect(asked.at(-1)).toEqual({ metadata: "read", checks: "write", pull_requests: "read" });
      expect(asked.filter((p) => p.checks === "write")).toHaveLength(1);
    });

    it("derives the conclusion from the outcome: only failed fails, and a skip links nothing", async () => {
      setUp("cychien/boot-2");
      await report({ ...ready("cychien/boot-2"), outcome: "failed", url: null, summary: "health: no answer" });
      await report({ ...ready("cychien/boot-2"), outcome: "waived", url: null, summary: "the owner reviews it without a preview" });
      expect(runs.map((r) => [r.body.conclusion, r.body.external_id, "details_url" in r.body])).toEqual([
        ["failure", "land-boot/v1/failed/0123456789abcdef", false],
        ["success", "land-boot/v1/waived/0123456789abcdef", false],
      ]);
    });

    it("refuses a closed pull request, a head it moved from, and a repository off the gate, writing nothing", async () => {
      setUp("cychien/boot-3");
      pull = { state: "open", head: { sha: "b".repeat(40) } };
      expect((await answer(await report(ready("cychien/boot-3")))).body.error).toBe("stale_head");
      pull = { state: "closed", head: { sha: HEAD } };
      expect((await answer(await report(ready("cychien/boot-3")))).body.error).toBe("closed");
      setUp("cychien/boot-ungated", []);
      expect((await answer(await report(ready("cychien/boot-ungated")))).body.error).toBe("not_gated");
      expect(runs).toEqual([]);
    });

    it("refuses a ready url that is not this repository's pull request preview in the owner's organization", async () => {
      setUp("cychien/boot-4");
      for (const url of [
        "https://boot-4-pr-13--project-site--default--bot-979.sprites.app/",
        "https://site-pr-12--project-site--default--bot-979.sprites.app/",
        "https://boot-pr-12--project-site--default--bot-979.sprites.app/",
        "https://boot-4-pr-12--project-site--default--other-org.sprites.app/",
        "https://boot-4-pr-12--project-site--default--bot-979.sprites.app.evil.example/",
        "https://evil.example/?h=boot-4-pr-12--project-site--default--bot-979.sprites.app",
        "https://boot-4-pr-12--project-site--default--bot-979.sprites.app@evil.example/",
        "http://boot-4-pr-12--project-site--default--bot-979.sprites.app/",
      ]) {
        expect((await answer(await report(ready("cychien/boot-4", { url })))).status, url).toBe(400);
      }
      delete (env as { SPRITES_ORG?: string }).SPRITES_ORG;
      expect((await answer(await report(ready("cychien/boot-4")))).body.error).toBe("not_configured");
      expect(runs).toEqual([]);
    });

    it("reads a cut repository name only where the uncut label could not fit a host label", () => {
      const long = "a-very-long-repository-name-for-the-host-label";
      expect(isSpritePreview(`https://a-very-long-repo-pr-7--project-x--default--bot-979.sprites.app/`, long, 7, "bot-979")).toBe(true);
      expect(isSpritePreview(`https://a-pr-7--project-x--default--bot-979.sprites.app/`, "ab", 7, "bot-979")).toBe(false);
      expect(isSpritePreview(`https://ab-pr-7-admin--project-x--default--bot-979.sprites.app/x`, "AB", 7, "bot-979")).toBe(true);
    });

    it("takes no name, conclusion, or permission from the caller, and needs a machine token", async () => {
      expect((await answer(await report({ ...ready("cychien/boot-5"), conclusion: "success" }))).status).toBe(400);
      expect((await answer(await report({ ...ready("cychien/boot-5"), key: "nothex" }))).status).toBe(400);
      expect((await answer(await report({ ...ready("cychien/boot-5"), summary: "two\nlines" }))).status).toBe(400);
      expect((await report(ready("cychien/boot-5"), "sg_wrong")).status).toBe(401);
      expect(runs).toEqual([]);
    });
  });

});

describe("setting a repository up from a bot's Sprite", () => {
  // `/land-setup <repo>` typed in the chat client reaches the gateway as the Desk's `permitSetup`; only then may that
  // bot's machine take a setup token while the repository has no gate, and have the gateway store its deploy secrets.
  const rpc = () => (exports as unknown as { GatewayRpc: GatewayContract }).GatewayRpc;
  const repoKey = nacl.box.keyPair();
  let gatedRepos: Set<string>;
  let asked: Record<string, string>[];
  let secrets: Map<string, { encrypted_value: string; key_id: string }>;
  const post = (path: string, body: unknown, bearer = token) =>
    gateway(path, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const answer = async (response: Response) => ({ status: response.status, body: (await response.json()) as Record<string, any> });
  const rules = (repo: string) =>
    gatedRepos.has(repo)
      ? [
          { type: "deletion", ruleset_id: 1 },
          { type: "non_fast_forward", ruleset_id: 1 },
          { type: "pull_request", ruleset_id: 1, parameters: { allowed_merge_methods: ["squash"], required_review_thread_resolution: true } },
          {
            type: "required_status_checks",
            ruleset_id: 1,
            parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: "land/policy", integration_id: 15368 }] },
          },
        ]
      : [];

  beforeEach(() => {
    gatedRepos = new Set();
    asked = [];
    secrets = new Map();
    github = (url, init) => {
      const path = url.slice("https://api.github.com".length);
      let m: RegExpExecArray | null;
      if (path === "/app") return new Response(JSON.stringify({ slug: "cychien-land" }));
      if (/^\/repos\/cychien\/[^/]+\/installation$/.test(path)) return new Response(JSON.stringify({ id: 7, app_slug: "cychien-land" }));
      if (path === "/app/installations/7/access_tokens" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { permissions: Record<string, string> };
        asked.push(body.permissions);
        return new Response(
          JSON.stringify({ token: `ghs_${asked.length}`, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: body.permissions, repositories: [{ id: 77 }] }),
          { status: 201 },
        );
      }
      if ((m = /^\/repos\/(cychien\/[^/]+)$/.exec(path))) return new Response(JSON.stringify({ id: 77, default_branch: "main" }));
      if ((m = /^\/repos\/(cychien\/[^/]+)\/rules\/branches\/main\?per_page=100$/.exec(path))) return new Response(JSON.stringify(rules(m[1])));
      if ((m = /^\/repos\/(cychien\/[^/]+)\/rulesets\/1$/.exec(path))) {
        return new Response(
          JSON.stringify({
            id: 1,
            name: "land",
            enforcement: "active",
            conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
            rules: rules(m[1]).map(({ type, parameters }) => ({ type, parameters })),
            current_user_can_bypass: "never",
          }),
        );
      }
      if (/^\/repos\/cychien\/[^/]+\/actions\/secrets\/public-key$/.test(path)) {
        return new Response(JSON.stringify({ key_id: "k1", key: btoa(String.fromCharCode(...repoKey.publicKey)) }));
      }
      if ((m = /^\/repos\/cychien\/[^/]+\/actions\/secrets\/([A-Z_]+)$/.exec(path)) && init?.method === "PUT") {
        secrets.set(m[1], JSON.parse(String(init.body)));
        return new Response(null, { status: 201 });
      }
      throw new Error(`unmocked GitHub request ${path}`);
    };
  });

  const open = (sealed: string) => {
    const bytes = Uint8Array.from(atob(sealed), (c) => c.charCodeAt(0));
    const ephemeral = bytes.slice(0, 32);
    const nonce = blake2b(new Uint8Array([...ephemeral, ...repoKey.publicKey]), { dkLen: 24 });
    const plain = nacl.box.open(bytes.slice(32), nonce, ephemeral, repoKey.secretKey);
    return plain && new TextDecoder().decode(plain);
  };

  it("reads only the owner's /land-setup command, and lets only that bot set up that repository", async () => {
    expect(await rpc().permitSetup("laptop", "please /land-setup cychien/site")).toBeNull();
    expect(await rpc().permitSetup("laptop", "/land-setup not a repo")).toBeNull();
    const refused = await answer(await post("/v1/github/setup-token", { repo: "cychien/site" }));
    expect(refused).toEqual({ status: 403, body: { error: "not_permitted", message: expect.stringContaining("/land-setup cychien/site") } });

    expect(await rpc().permitSetup("bot-other", "/land-setup cychien/site")).toEqual({ repo: "cychien/site" });
    expect((await post("/v1/github/setup-token", { repo: "cychien/site" })).status).toBe(403);
    expect(await rpc().permitSetup("laptop", "  /land-setup Cychien/Site  ")).toEqual({ repo: "Cychien/Site" });
    expect((await post("/v1/github/setup-token", { repo: "cychien/other" })).status).toBe(403);
    expect(asked).toEqual([]);
  });

  it("mints the setup token for a permitted repository with no gate, and refuses one whose gate stands", async () => {
    await rpc().permitSetup("laptop", "/land-setup cychien/site");
    const minted = await answer(await post("/v1/github/setup-token", { repo: "cychien/site" }));
    expect(minted.status).toBe(200);
    expect(minted.body).toMatchObject({ bot: "cychien-land[bot]", repo: "cychien/site", permissions: SETUP_PERMISSIONS, relay: "https://land-relay.example.workers.dev" });
    expect(asked.at(-1)).toEqual(SETUP_PERMISSIONS);

    gatedRepos.add("cychien/site");
    expect(await answer(await post("/v1/github/setup-token", { repo: "cychien/site" }))).toEqual({
      status: 409,
      body: { error: "already_gated", message: expect.stringContaining("pull request the owner reviews") },
    });
    expect(asked.filter((p) => p.administration)).toHaveLength(1);
  });

  it("stores the deploy credentials as sealed repository secrets the bot never sees", async () => {
    expect((await post("/v1/github/deploy-secrets", { repo: "cychien/site", provider: "cloudflare" })).status).toBe(403);
    await rpc().permitSetup("laptop", "/land-setup cychien/site");
    expect((await post("/v1/github/deploy-secrets", { repo: "cychien/site", provider: "vercel" })).status).toBe(400);
    const stored = await answer(await post("/v1/github/deploy-secrets", { repo: "cychien/site", provider: "cloudflare" }));
    expect(stored).toEqual({ status: 200, body: { set: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"] } });
    expect(JSON.stringify(stored.body)).not.toContain("cf-deploy-token");
    expect(open(secrets.get("CLOUDFLARE_API_TOKEN")!.encrypted_value)).toBe("cf-deploy-token");
    expect(open(secrets.get("CLOUDFLARE_ACCOUNT_ID")!.encrypted_value)).toBe("cf-account");
    expect(secrets.get("CLOUDFLARE_API_TOKEN")!.key_id).toBe("k1");
    expect(asked.at(-1)).toEqual({ metadata: "read", secrets: "write" });
  });
});

describe("a project Sprite's bot token", () => {
  const issue = (body: unknown, bearer = token) =>
    gateway("/v1/sprites/token", {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("is issued once to the owner's machine, and the new token names its Sprite", async () => {
    const first = await issue({ sprite: "project-brew" });
    expect(first.status).toBe(201);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const issued = (await first.json()) as { sprite: string; token: string };
    expect(issued.sprite).toBe("project-brew");
    expect(await book().tokenName(issued.token)).toBe("project-brew");
    const again = await issue({ sprite: "project-brew" });
    expect([again.status, ((await again.json()) as { error: string }).error]).toEqual([409, "exists"]);
    expect(await book().tokenName(issued.token)).toBe("project-brew");
  });

  it("is never issued to a Sprite's own token, nor for a name that is not a project Sprite", async () => {
    const sprite = await book().createToken("project-site");
    const refused = await issue({ sprite: "project-brew" }, sprite);
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([403, "forbidden"]);
    for (const body of [{ sprite: "brew" }, { sprite: "project-Brew" }, { sprite: "project-brew", ttl: 1 }, []]) {
      expect((await issue(body)).status).toBe(400);
    }
    expect((await issue({ sprite: "project-brew" }, "not-a-token")).status).toBe(401);
    expect((await book().tokens()).map((t) => t.name).filter((n) => n.startsWith("project-"))).toEqual(["project-site"]);
    const bot = await book().createToken("bot-garden");
    expect((await issue({ sprite: "project-brew" }, bot)).status).toBe(403);
  });
});

describe("a preview's URL setting", () => {
  let project: string;
  let puts: { url: string; authorization: string | null; beta: string | null; body: unknown }[];
  const set = (body: unknown, bearer = project) =>
    gateway("/v1/sprites/url-auth", {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const outcome = async (response: Response) => ({ status: response.status, body: (await response.json()) as Record<string, unknown> });

  beforeEach(async () => {
    (env as { SPRITES_TOKEN?: string }).SPRITES_TOKEN = "org-token";
    project = await book().createToken("project-site");
    puts = [];
    sprites = (url, init) => {
      const headers = new Headers(init?.headers);
      puts.push({ url: `${init?.method} ${url}`, authorization: headers.get("authorization"), beta: headers.get("sprites-api-beta"), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ name: "project-site" }));
    };
  });
  afterEach(() => delete (env as { SPRITES_TOKEN?: string }).SPRITES_TOKEN);

  it("sets one preview service of the caller's own Sprite with the organization's token", async () => {
    expect(await outcome(await set({ sprite: "project-site", service: "site-pr-7-admin", auth: "public" }))).toEqual({
      status: 200,
      body: { sprite: "project-site", service: "site-pr-7-admin", auth: "public" },
    });
    expect(await outcome(await set({ sprite: "project-site", service: "site-pr-7", auth: "sprite" }))).toMatchObject({ status: 200 });
    expect(puts).toEqual([
      { url: "PUT https://api.sprites.dev/v1/sprites/project-site", authorization: "Bearer org-token", beta: "2026-12-01", body: { url_settings: { services: { "site-pr-7-admin": { auth: "public" } } } } },
      { url: "PUT https://api.sprites.dev/v1/sprites/project-site", authorization: "Bearer org-token", beta: "2026-12-01", body: { url_settings: { services: { "site-pr-7": { auth: "sprite" } } } } },
    ]);
  });

  it("allows a draft preview on this Sprite and only a well-formed draft service name", async () => {
    const service = "draft-0fedcba98765";
    for (const auth of ["public", "sprite"]) {
      expect((await set({ sprite: "project-site", service, auth })).status).toBe(200);
    }
    for (const invalid of ["draft", "draft-1", service + "a", service + "--other", "draft-zfedcba98765"]) {
      expect((await set({ sprite: "project-site", service: invalid, auth: "public" })).status).toBe(400);
    }
    expect((await set({ sprite: "project-other", service, auth: "public" })).status).toBe(403);
    expect(puts).toHaveLength(2);
  });

  it("allows a founder bot to change only its own preview URL regardless of its machine name", async () => {
    const names = ["bot-garden", "spare-1111111111", "renamed"];
    for (const sprite of names) {
      const bearer = await book().createToken(sprite, "garden");
      expect((await set({ sprite: "project-site", service: "site-pr-7", auth: "public" }, bearer)).status).toBe(403);
      expect((await set({ sprite, service: "site-pr-7", auth: "sprite" }, bearer)).status).toBe(200);
    }
    expect(puts.map((p) => p.url)).toEqual(names.map((name) => `PUT https://api.sprites.dev/v1/sprites/${name}`));
  });

  it("touches no Sprite but the caller's, and no URL but a preview service's", async () => {
    expect((await outcome(await set({ sprite: "project-site", service: "site-pr-7", auth: "public" }, token))).body.error).toBe("forbidden");
    for (const body of [
      { sprite: "project-site", service: "site-pr-7", auth: "public", name: "x" },
      { sprite: "site", service: "site-pr-7", auth: "public" },
      { sprite: "project-site", service: "site", auth: "public" },
      { sprite: "project-site", service: "site-pr-0", auth: "public" },
      { sprite: "project-site", service: "site-pr-7--project-other", auth: "public" },
      { sprite: "project-site", service: "Site-pr-7", auth: "public" },
      { sprite: "project-site", service: `${"a".repeat(60)}-pr-7`, auth: "public" },
      { sprite: "project-site", service: "site-pr-7", auth: "private" },
      { sprite: "project-site", auth: "public" },
      { service: "site-pr-7", auth: "public" },
      ["site-pr-7"],
    ]) {
      expect((await set(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await set({ sprite: "project-site", service: "site-pr-7", auth: "public" }, "sg_wrong")).status).toBe(401);
    expect((await outcome(await set({ sprite: "project-other", service: "site-pr-7", auth: "public" })))).toMatchObject({ status: 403, body: { error: "wrong_sprite" } });
    expect(puts).toEqual([]);
  });

  it("says a gone service is gone, an upstream refusal is upstream's, and a gateway without the token is unset", async () => {
    sprites = () => new Response('{"error":{"code":"service_not_found"}}', { status: 404 });
    expect((await outcome(await set({ sprite: "project-site", service: "site-pr-7", auth: "sprite" }))).body.error).toBe("service_not_found");
    sprites = () => new Response('{"error":"this token cannot update a sprite\'s provider parameters"}', { status: 403 });
    expect(await outcome(await set({ sprite: "project-site", service: "site-pr-7", auth: "public" }))).toMatchObject({ status: 502, body: { error: "upstream_error" } });
    sprites = (_url, init) => new Response(`bad request: ${new Headers(init?.headers).get("authorization")}`, { status: 400 });
    const echoed = await set({ sprite: "project-site", service: "site-pr-7", auth: "public" });
    expect([echoed.status, (await echoed.text()).includes("org-token")]).toEqual([502, false]);
    sprites = () =>
      new Response(new ReadableStream({ start: (controller) => controller.error(new Error("connection reset")) }), { status: 500 });
    expect(await outcome(await set({ sprite: "project-site", service: "site-pr-7", auth: "public" }))).toMatchObject({ status: 502, body: { error: "upstream_unreachable" } });
    sprites = () =>
      new Response(new ReadableStream({ start: (controller) => controller.error(new Error("connection reset")) }), { status: 200 });
    expect(await outcome(await set({ sprite: "project-site", service: "site-pr-7", auth: "public" }))).toMatchObject({ status: 200 });
    delete (env as { SPRITES_TOKEN?: string }).SPRITES_TOKEN;
    expect(await outcome(await set({ sprite: "project-site", service: "site-pr-7", auth: "public" }))).toMatchObject({ status: 503, body: { error: "not_configured" } });
  });
});

describe("telemetry", () => {
  const callRecords = async (count: number) => {
    await vi.waitFor(async () => expect((await telemetry.seen()).calls).toHaveLength(count));
    return (await telemetry.seen()).calls;
  };

  it("records every call the gateway makes for a machine, with its session, cost, duration, and outcome", async () => {
    const grant = await requestGrant(token, { cap_usd: 1 });
    await allow(grant.body.grant, owner);
    const before = Date.now();
    const paid = await call("search-volume", VOLUME, token, grant.body.run_token, "s-42", "claude");
    expect(paid.status).toBe(200);
    upstream = () => { throw new Error("connection reset"); };
    expect((await call("user-data", {}, token, undefined, "s-42", "claude")).status).toBe(424);
    const records = await callRecords(2);
    expect(records.map((c) => [c.operation, c.provider, c.session, c.agent, c.machine, c.via, c.chargedUsd, c.ok, c.status])).toEqual([
      ["search-volume", "fixture", "s-42", "claude", "laptop", "grant", 0.075, true, 200],
      ["user-data", "fixture", "s-42", "claude", "laptop", "free", null, null, null],
    ]);
    expect(records[0].estimateUsd).toBeCloseTo(0.09);
    expect(records.every((c) => c.started >= before && c.started <= Date.now() && c.relayedBy === undefined)).toBe(true);
  });

  it("never fails a call when telemetry cannot take its row, and logs the failure", async () => {
    const bound = env.TELEMETRY;
    (env as { TELEMETRY: unknown }).TELEMETRY = { recordCall: () => Promise.reject(new Error("telemetry is down")) };
    const logged: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void logged.push(String(line)));
    try {
      expect((await call("user-data", {}, token)).status).toBe(200);
      await vi.waitFor(() =>
        expect(logged.map((line) => JSON.parse(line))).toContainEqual({ "event.name": "gateway.telemetry_failed", operation: "user-data", error: "Error: telemetry is down" }),
      );
    } finally {
      (env as { TELEMETRY: unknown }).TELEMETRY = bound;
    }
  });

  it("forwards a machine's OTLP logs to telemetry, the same body under the machine its token names, and relays the answer", async () => {
    const body = JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: [{ key: "event.name", value: { stringValue: "user_prompt" } }] }] }] }] });
    const send = (headers: Record<string, string>) => gateway("/otlp/v1/logs", { method: "POST", headers, body });
    const taken = await send({ authorization: `Bearer ${token}`, "content-type": "application/json" });
    expect([taken.status, await taken.json()]).toEqual([200, { partialSuccess: {} }]);
    expect((await send({ authorization: `Bearer ${token}`, "content-type": "application/x-protobuf" })).status).toBe(415);
    expect((await send({ authorization: "Bearer sg_wrong", "content-type": "application/json" })).status).toBe(401);
    expect((await telemetry.seen()).forwarded).toEqual([
      { machine: "laptop", contentType: "application/json", authorization: null, body },
      { machine: "laptop", contentType: "application/x-protobuf", authorization: null, body },
    ]);
  });
});

describe("autonomous grants", () => {
  it("let a run spend without asking, up to the amount the owner allowed with a passkey, until the run ends", async () => {
    const requested = await requestGrant(token);
    expect(requested.status).toBe(201);
    expect(requested.body.status).toBe("pending");
    expect(requested.body.approve_url).toBe(`${ORIGIN}/approve/grant/${requested.body.grant}`);
    await vi.waitFor(() => expect(requests()).toHaveLength(1));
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

    const current = (await (await gateway("/v1/grants/current", { headers: { authorization: `Bearer ${token}`, "x-bot-run": run } })).json()) as Record<string, unknown>;
    expect(current).toMatchObject({ status: "active", cap_usd: 0.1, spent_usd: 0.06 });
    const ended = await gateway("/v1/grants/current/end", { method: "POST", headers: { authorization: `Bearer ${token}`, "x-bot-run": run } });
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

  it("ask the owner to allow exactly the cap the run asked for, with what it counts", async () => {
    const requested = await requestGrant(token, { cap_usd: 0.62, basis: "40 keyword-ideas calls and 20 SERPs" });
    await vi.waitFor(() => expect(requests().at(-1)).toMatchObject({ kind: "grant", capUsd: 0.62, commands: 0 }));
    const page = await (await gateway(`/approve/grant/${requested.body.grant}`)).text();
    expect(page).toContain("This run asks to spend up to $0.62 without asking you.");
    expect(page).toContain("Allow with passkey");
    expect(page).toContain("40 keyword-ideas calls and 20 SERPs");
    expect(page).not.toContain("Prices per call");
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
    await vi.waitFor(() => expect(requests().at(-1)).toMatchObject({ kind: "grant", capUsd: 0, commands: 1 }));
    const page = await (await gateway(`/approve/grant/${body.grant}`)).text();
    expect(page).toContain(`<code>${deploy}</code>`);
    expect(page).not.toContain('class="price"');
    const current = async () =>
      (await (await gateway("/v1/grants/current", { headers: { authorization: `Bearer ${token}`, "x-bot-run": body.run_token } })).json()) as Record<string, unknown>;
    expect(await current()).toMatchObject({ status: "pending", commands: [deploy] });
    await allow(body.grant, owner);
    expect(await current()).toMatchObject({ status: "active", cap_usd: 0, commands: [deploy] });
    expect((await call("search-volume", VOLUME, token, body.run_token)).status).toBe(402);

    const both = await requestGrant(token, { commands: ["git push origin main"] });
    await vi.waitFor(() => expect(requests().at(-1)).toMatchObject({ kind: "grant", capUsd: 0.1, commands: 1 }));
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

  it("show what each account's machines cost in a month, beside the hours it was charged", async () => {
    const H = 3_600_000;
    const last = Date.UTC(2026, 10, 30, 23);
    const costs = async (query = "") => {
      const response = await asOwner(`/admin/costs${query}`);
      expect(response.status).toBe(200);
      return (await response.text()).replace(/<style>.*?<\/style>/s, "").replace(/<\/t[dh]>/g, " ").replace(/<(?!a )(?!\/a)[^>]+>/g, "\n").replace(/ \n+/g, " ").replace(/\s*\n\s*/g, "\n");
    };
    expect(await (await asOwner("/admin")).text()).toContain('<a href="/admin/costs">');
    expect((await gateway("/admin/costs")).status).toBe(401);
    expect((await asOwner("/admin/costs", {}, { email: "someone@example.com" })).status).toBe(403);
    expect(await costs()).toContain("Nothing is recorded for this month.");

    const dana = accountId("aaaaaaaaaaaaaaaa");
    const minute = (at: number, cpu: number, memory: number, disk: number) => [{ at, cpu, memory, disk, storedBytes: 0 }];
    await env.DIRECTORY.prepare("INSERT OR REPLACE INTO accounts (id, email, name, created_at) VALUES (?, 'dana&co@example.com', 'Dana', 1)").bind(dana).run();
    await ledger(env, dana).recordWork({ bot: "garden", generation: 1, seq: 1, fromMs: last, toMs: last + H / 2 });
    await ledger(env, dana).recordCosts(last, [
      { bot: "garden", upSince: null, minutes: [...minute(last, 0.06, 0.17, 0.01), ...minute(last + 40 * 60_000, 0, 0, 0.002)] },
      { bot: "fern", upSince: null, minutes: minute(last, 0, 0, 0.03) },
    ]);
    await ledger(env, dana).recordCosts(last + H, [{ bot: "fern", upSince: null, minutes: minute(last + H, 0, 0, 0.004) }]);
    await runInDurableObject(ledger(env, dana), (_, state) => state.storage.sql.exec("INSERT INTO space_uses (hour_ms, ms) VALUES (?, ?)", last + H, 0.2 * H));
    await runInDurableObject(machinePool(env), (_, state) => {
      for (const hour of [last, last + H]) state.storage.sql.exec("INSERT INTO cost_hours (provider, cell, hour_ms, unowned_usd) VALUES ('sprites', 'org', ?, 0.05)", hour);
    });

    const november = await costs("?month=2026-11");
    expect(november).toContain("Machine costs in November 2026\nFrom 2026-11-30 23:00 UTC to 2026-12-01 00:00 UTC.\n$0.32\nOf that, $0.05 was for machines that belong to no bot.\n");
    expect(november).toContain("Account On, by the clock Compute hours Cost CPU Memory Disk Not counted dana&amp;co@example.com 0.5 2.0 $0.27 $0.06 $0.17 $0.04 $0.03 ");
    expect(november).toContain("dana&amp;co@example.com, 2 bots\n");
    expect(november).toContain("garden 0.5 2.0 $0.24 $0.06 $0.17 $0.01 &lt;$0.01 fern 0.0 0.0 $0.03 $0.00 $0.00 $0.03 $0.03 ");
    expect(november).toContain('<a href="/admin/costs?month=2026-12">December 2026</a>');
    expect(november).not.toContain("month=2026-10");

    expect(november).not.toContain("-0.00");

    const december = await costs("?month=2026-12");
    expect(december).toContain("From 2026-12-01 00:00 UTC to 2026-12-01 01:00 UTC.");
    expect(december).toContain("dana&amp;co@example.com, 1 bot\n");
    expect(december).toContain("fern 0.0 0.0 &lt;$0.01 $0.00 $0.00 &lt;$0.01 &lt;$0.01 Space past the plan’s 0.0 0.2 $0.00 ");
    expect(december).toContain('<a href="/admin/costs?month=2026-11">November 2026</a>');
    expect(december).not.toContain("month=2027-01");
  });

  it("show who keeps writing to their bots, by the owner's own days", async () => {
    const DAY = 86_400_000;
    const today = dayNumber("Asia/Taipei", Date.now());
    const begins = (daysAgo: number) => dayStart("Asia/Taipei", today - daysAgo);
    const read = async () => {
      const response = await asOwner("/admin/usage");
      expect(response.status).toBe(200);
      return response.text();
    };
    const text = (html: string) => html.replace(/<style>.*?<\/style>/s, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(await (await asOwner("/admin")).text()).toContain('<a href="/admin/usage">');
    expect((await gateway("/admin/usage")).status).toBe(401);
    expect((await asOwner("/admin/usage", {}, { email: "someone@example.com" })).status).toBe(403);
    await env.DIRECTORY.prepare("DELETE FROM accounts WHERE id <> 'owner'").run();
    expect(text(await read())).toContain("還沒有可以看的帳號");

    const [dana, eva, finn] = ["aaaaaaaaaaaaaaaa", "abbbbbbbbbbbbbbb", "accccccccccccccc"].map((id) => accountId(id)) as [AccountId, AccountId, AccountId];
    const join = env.DIRECTORY.prepare("INSERT INTO accounts (id, email, name, created_at) VALUES (?, ?, '', ?)");
    await env.DIRECTORY.batch([
      join.bind(dana, "d<n&a@example.com", begins(15)),
      join.bind(eva, "eva@example.com", begins(8) + DAY - 1),
      join.bind(finn, "finn@example.com", begins(0)),
    ]);
    const M = 60_000;
    await telemetry.setMessages(accountId("owner"), [{ at: begins(1), messages: 99 }]);
    await telemetry.setMessages(dana, [{ at: begins(9) + DAY - M, messages: 9 }, { at: begins(8), messages: 1 }, { at: begins(1) + 10 * M, messages: 1 }, { at: begins(1) + 12 * M, messages: 2 }]);
    await telemetry.setMessages(eva, [{ at: begins(8) + DAY - M, messages: 5 }]);
    const on = (seq: number, bot: string, fromMs: number, minutes: number) => ledger(env, dana).recordWork({ bot, generation: 1, seq, fromMs, toMs: fromMs + minutes * M });
    await on(1, "garden", begins(1) - 60 * M, 5);
    await on(2, "garden", begins(1) - 30 * M, 45);
    await on(1, "fern", begins(1) + 16 * M, 14);
    await on(2, "fern", begins(1) + 600 * M, 60);

    const html = await read();
    const page = text(html);
    expect(page).toContain("最近 7 天，3 個帳號裡有 1 個在用，但 d&lt;n&amp;a 的訊息比前 7 天少了一半以上 ");
    expect(page).toContain("Asia/Taipei 時區。不含你自己的帳號。");
    expect(page).toContain("帳號 第 1 週 第 2 週 第 3 週 d&lt;n&amp;a 1 / 7 天 9 則 1 / 7 天 1 則 1 / 2 天 3 則 eva 1 / 7 天 5 則 0 / 2 天 0 則 finn 0 / 1 天 0 則 ");
    expect(page).not.toContain("99");
    expect(html).not.toContain("d<n");
    expect(html).toMatch(/data-tip="3 則訊息\n\d\d-\d\d（.）\n機器開著 1\.5 小時"/);
    expect(html).toContain('data-tip="3 則訊息\n00:00 開始，機器開著 30 分鐘"');
    expect(html).toContain('data-tip="沒有人發訊息\n10:00 開始，機器開著 60 分鐘"');
    expect(html).toContain('data-tip="沒有人發訊息\n23:00 開始，機器開著 5 分鐘"');
    expect(html).toContain('data-tip="沒有人發訊息\n23:30 開始，機器開著 30 分鐘"');

    await telemetry.setMessages(eva, "down");
    const partly = text(await read());
    expect(partly).toContain("現在讀不到 eva 的訊息，所以沒有列出來。");
    expect(partly).toContain("最近 7 天，2 個帳號裡有 1 個在用");
    expect(partly.match(/eva/g)).toHaveLength(1);
  });

  it("begin a day at the owner's midnight, also where clocks change or are off by a quarter hour", () => {
    const day = (date: string) => Date.parse(date) / 86_400_000;
    for (const [zone, date, start] of [
      ["UTC", "2026-12-30", "2026-12-30T00:00:00Z"],
      ["Asia/Taipei", "2026-12-30", "2026-12-29T16:00:00Z"],
      ["Asia/Kathmandu", "2026-12-30", "2026-12-29T18:15:00Z"],
      ["America/New_York", "2026-03-08", "2026-03-08T05:00:00Z"],
      ["America/New_York", "2026-03-09", "2026-03-09T04:00:00Z"],
      ["America/New_York", "2026-11-02", "2026-11-02T05:00:00Z"],
    ] as const) {
      expect(dayStart(zone, day(date))).toBe(Date.parse(start));
      expect([dayNumber(zone, Date.parse(start) - 1), dayNumber(zone, Date.parse(start))]).toEqual([day(date) - 1, day(date)]);
    }
  });

  it("show the cost of a month in which no bot had a machine, and never less than nothing as not counted", async () => {
    const H = 3_600_000;
    const text = async (month: string) => (await (await asOwner(`/admin/costs?month=${month}`)).text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    const january = Date.UTC(2025, 0, 1);
    const february = Date.UTC(2025, 1, 1);
    await runInDurableObject(machinePool(env), (_, state) => {
      for (const hour of [january, february]) state.storage.sql.exec("INSERT INTO cost_hours (provider, cell, hour_ms, unowned_usd) VALUES ('sprites', 'org', ?, 0.02)", hour);
    });
    expect(await text("2024-12")).toMatch(/Nothing is recorded for this month\. .* three hours after it ends\. January 2025 /);
    expect(await text("2025-01")).toContain("$0.02 Of that, $0.02 was for machines that belong to no bot. Accounts No bot had a machine.");

    const eva = accountId("abbbbbbbbbbbbbbb");
    await env.DIRECTORY.prepare("INSERT OR REPLACE INTO accounts (id, email, name, created_at) VALUES (?, 'eva@example.com', 'Eva', 1)").bind(eva).run();
    await ledger(env, eva).recordWork({ bot: "reed", generation: 1, seq: 1, fromMs: february, toMs: february + H });
    // Added up in another order, these come to a hair less than what was counted.
    const minutes = [{ at: february, cpu: 0.01, memory: 0.08, disk: 0.01, storedBytes: 0 }, { at: february + 60_000, cpu: 0.08, memory: 0.001, disk: 0.02, storedBytes: 0 }];
    await ledger(env, eva).recordCosts(february, [{ bot: "reed", upSince: null, minutes }]);
    expect(await text("2025-02")).toMatch(/reed 1\.0 [\d.]+ (?:\$\d\.\d\d ){4}\$0\.00 /);
  });

  it("add a passkey only with an existing one, so whatever drives the browser cannot add its own", async () => {
    const intruder = await SoftAuthenticator.create();
    const refused = await registerPasskey(intruder, "intruder");
    expect(refused.body.authorize).toBe(true);
    expect((await registerPasskey(intruder, "intruder", intruder)).status).toBe(400);
    const phone = await SoftAuthenticator.create();
    expect((await registerPasskey(phone, "iPhone", owner)).status).toBe(200);
    expect(((await book().passkeys("gw.example.com")) as { name: string }[]).map((k) => k.name)).toEqual(["MacBook", "iPhone"]);
  });

  it("forget every passkey once per PASSKEY_RESET a deploy sets, so a first one registers again on the owner's sign-in", async () => {
    const adminWith = async (mark: string) => {
      const ctx = createExecutionContext();
      const request = new Request(`${ORIGIN}/admin`, { headers: { "cf-access-jwt-assertion": await accessJwt() } });
      const response = await worker.fetch(request, { ...env, PASSKEY_RESET: mark } as GatewayEnv, ctx);
      await waitOnExecutionContext(ctx);
      return response.status;
    };
    const newHost = await SoftAuthenticator.create();
    expect((await registerPasskey(newHost, "iPhone")).body.authorize).toBe(true);
    expect(await adminWith("2026-12-07")).toBe(200);
    expect(await book().passkeys("gw.example.com")).toEqual([]);
    expect((await registerPasskey(newHost, "iPhone")).status).toBe(200);
    expect(await adminWith("2026-12-07")).toBe(200);
    expect(((await book().passkeys("gw.example.com")) as { name: string }[]).map((k) => k.name)).toEqual(["iPhone"]);
    expect((await registerPasskey(await SoftAuthenticator.create(), "intruder")).body.authorize).toBe(true);
  });

  it("says a first passkey on a new RP ID waits for a PASSKEY_RESET, naming where the passkeys are, then takes one", async () => {
    expect((await registerPasskey(await SoftAuthenticator.create(), "MacBook")).status).toBe(200);
    const rpID = (env as { RP_ID?: string }).RP_ID;
    (env as { RP_ID?: string }).RP_ID = "example.com";
    try {
      expect(await ownerJson("/admin/passkeys/options", { name: "mac" })).toEqual({
        status: 409,
        body: { message: "Your passkeys belong to gw.example.com, not example.com, so none can authorize one here. Deploy the gateway with a new PASSKEY_RESET to register a first one again." },
      });
      const ctx = createExecutionContext();
      const admin = new Request(`${ORIGIN}/admin`, { headers: { "cf-access-jwt-assertion": await accessJwt() } });
      expect((await worker.fetch(admin, { ...env, PASSKEY_RESET: "2026-12-14" } as GatewayEnv, ctx)).status).toBe(200);
      await waitOnExecutionContext(ctx);
      const first = await ownerJson("/admin/passkeys/options", { name: "mac" });
      expect([first.status, first.body.options.rp.id]).toEqual([200, "example.com"]);
    } finally {
      (env as { RP_ID?: string }).RP_ID = rpID;
    }
  });

  it("refuse a decision posted from another origin", async () => {
    const { ticket } = (await (await call("search-volume", VOLUME, token)).json()) as { ticket: string };
    const crossSite = await gateway(`/approve/${ticket}/options`, { method: "POST", body: JSON.stringify({ decision: "deny" }), headers: { "content-type": "application/json" } });
    expect(crossSite.status).toBe(403);
    expect((await book().ticket(ticket))!.status).toBe("pending");
  });
});

describe("metering and RPC grants", () => {
  const rpc = () => (exports as unknown as { GatewayRpc: GatewayContract }).GatewayRpc;
  let laptop: OnBehalf;
  beforeEach(async () => {
    laptop = { machine: "laptop", credential: await sha256(token), session: "s-9", agent: "claude", runToken: null };
  });
  const GATEWAY = ORIGIN;
  const held = (outcome: CallOutcome) => {
    expect(outcome.kind).toBe("held");
    return outcome as Extract<CallOutcome, { kind: "held" }>;
  };

  it("run a free call and answer what the HTTP route would, recorded as relayed by tools", async () => {
    const outcome = await metered("user-data", {}, laptop, "tools", null);
    expect(outcome).toEqual({
      kind: "done",
      ok: true,
      status: 200,
      body: { status_code: 20000, cost: 0.075, tasks: [{ status_code: 20000, result: [{ items: [] }] }] },
      charge: expect.stringMatching(/^c_/),
      via: "free",
      estimateUsd: 0,
      chargedUsd: 0.075,
    });
    await vi.waitFor(async () => expect((await telemetry.seen()).calls).toHaveLength(1));
    expect((await telemetry.seen()).calls[0]).toMatchObject({ operation: "user-data", machine: "laptop", session: "s-9", agent: "claude", ok: true, relayedBy: "tools" });
  });

  it("hold a paid call on a bound ticket that only its redeem uses, once", async () => {
    const first = held(await metered("search-volume", VOLUME, laptop, "tools", null));
    expect(first).toMatchObject({ operation: "search-volume", approveUrl: `${GATEWAY}/approve/${first.ticket}`, grant: null });
    expect(first.message).toBe(`Needs the user's approval. The user approves this one call ($0.09) on its card in their chat app, or at ${GATEWAY}/approve/${first.ticket}.`);
    expect(first.priceUsd).toBeCloseTo(0.09);
    await vi.waitFor(() => expect(requests()).toHaveLength(1));
    expect(await book().ticket(first.ticket)).toMatchObject({ status: "pending", session: "s-9", token: "laptop" });
    await approve(first.ticket, owner);

    const http = await call("search-volume", VOLUME, token);
    expect(http.status).toBe(402);
    expect(((await http.json()) as { ticket: string }).ticket).not.toBe(first.ticket);
    expect(held(await metered("search-volume", VOLUME, laptop, "tools", null)).ticket).not.toBe(first.ticket);
    expect(upstreamCalls()).toHaveLength(0);

    const ran = await metered("search-volume", VOLUME, laptop, "tools", first.ticket);
    expect(ran).toMatchObject({ kind: "done", ok: true, via: "ticket", chargedUsd: 0.075 });
    expect(upstreamCalls()).toHaveLength(1);
    expect(await metered("search-volume", VOLUME, laptop, "tools", first.ticket)).toEqual({
      kind: "refused",
      error: "ticket_mismatch",
      message: `This call cannot redeem ticket ${first.ticket}: ticket ${first.ticket} is used.`,
      problems: [],
    });
    expect(upstreamCalls()).toHaveLength(1);
  });

  it("redeem only that ticket: approved, issued to the same machine, for the same request, never a grant instead", async () => {
    const desktop = await book().createToken("desktop");
    const { ticket } = held(await metered("search-volume", VOLUME, laptop, "tools", null));
    const grant = await rpc().requestGrant({ run: "r-1", label: "research", capUsd: 1, basis: "search volume" }, laptop, "tools");
    await allow(grant.grant, owner);
    const withGrant = { ...laptop, runToken: grant.runToken };

    const pending = held(await metered("search-volume", VOLUME, withGrant, "tools", ticket));
    expect([pending.ticket, pending.grant]).toEqual([ticket, null]);
    const mismatch = async (task: unknown, onBehalf: OnBehalf, redeem: string) =>
      ((await metered("search-volume", task as Record<string, unknown>, onBehalf, "tools", redeem)) as { error?: string; message?: string });
    expect(await mismatch({ ...VOLUME, keywords: ["x"] }, laptop, ticket)).toMatchObject({ error: "ticket_mismatch", message: expect.stringContaining("another request") });
    expect(await mismatch(VOLUME, { ...laptop, machine: "desktop", credential: await sha256(desktop) }, ticket)).toMatchObject({ error: "ticket_mismatch", message: expect.stringContaining("no ticket") });
    expect(await mismatch(VOLUME, laptop, "t_nope")).toMatchObject({ error: "ticket_mismatch", message: expect.stringContaining("no ticket t_nope") });

    await decideTicket(ticket, "deny", owner);
    expect(await metered("search-volume", VOLUME, laptop, "tools", ticket)).toMatchObject({ kind: "denied", ticket });
    expect(upstreamCalls()).toHaveLength(0);
    expect(requests()).toHaveLength(2);
  });

  it("never take an approval an HTTP caller waits on, and keep a request the owner denied denied on every path", async () => {
    const { ticket } = (await (await call("search-volume", VOLUME, token)).json()) as { ticket: string };
    await approve(ticket, owner);
    expect(held(await metered("search-volume", VOLUME, laptop, "tools", null)).ticket).not.toBe(ticket);
    const ran = await call("search-volume", VOLUME, token);
    expect([ran.status, ran.headers.get("x-gateway-via")]).toEqual([200, "ticket"]);

    const other = { ...VOLUME, keywords: ["denied"] };
    const refused = (await (await call("search-volume", other, token)).json()) as { ticket: string };
    await decideTicket(refused.ticket, "deny", owner);
    expect(await metered("search-volume", other, laptop, "tools", null)).toMatchObject({ kind: "denied", ticket: refused.ticket });
    expect(upstreamCalls()).toHaveLength(1);
  });

  it("ask each machine for its own approval of the same request, so its bot's chat gets the card and only it can run it", async () => {
    const sprite = await book().createToken("project-site");
    const laptopAsked = (await (await call("search-volume", VOLUME, token)).json()) as { ticket: string };
    const spriteAsked = (await (await call("search-volume", VOLUME, sprite)).json()) as { ticket: string };
    expect(spriteAsked.ticket).not.toBe(laptopAsked.ticket);
    await vi.waitFor(() => expect(requests().map((n) => (n as { machine: string }).machine)).toEqual(["laptop", "project-site"]));
    const status = async (id: string, bearer: string) => (await gateway(`/v1/tickets/${id}`, { headers: { authorization: `Bearer ${bearer}` } })).json();
    expect(await status(spriteAsked.ticket, sprite)).toEqual({ id: spriteAsked.ticket, status: "pending" });

    await approve(laptopAsked.ticket, owner);
    expect((await call("search-volume", VOLUME, sprite)).status).toBe(402);
    await decideTicket(spriteAsked.ticket, "deny", owner);
    expect((await call("search-volume", VOLUME, token)).status).toBe(200);
    expect(upstreamCalls()).toHaveLength(1);
  });

  it("refuse every call and grant ask once the machine's bot token is revoked, whatever the bound Worker cached", async () => {
    const grant = await rpc().requestGrant({ run: "r-5", label: "research", capUsd: 1, basis: "search volume" }, laptop, "tools");
    await allow(grant.grant, owner);
    const spender = { ...laptop, runToken: grant.runToken };
    expect(await metered("search-volume", VOLUME, spender, "tools", null)).toMatchObject({ kind: "done", via: "grant" });
    expect((await asOwner("/admin/tokens/laptop/revoke", form({}))).status).toBe(303);

    const revoked = { kind: "refused", error: "unauthorized", message: "The bot token this call came with is revoked; nothing ran.", problems: [] };
    expect(await metered("search-volume", { ...VOLUME, keywords: ["again"] }, spender, "tools", null)).toEqual(revoked);
    expect(await metered("user-data", {}, laptop, "tools", null)).toEqual(revoked);
    expect(await metered("user-data", {}, { ...laptop, account: "owner" as AccountId }, "tools", null)).toEqual(revoked);
    const asked = await rpc().requestGrant({ run: "r-6", label: "more", capUsd: 1, basis: "b" }, laptop, "tools").then(() => null, (e: Error) => e.message);
    expect(asked).toBe("unauthorized: the bot token this grant was asked with is revoked");
    expect(upstreamCalls()).toHaveLength(1);
    expect(requests()).toHaveLength(1);
  });

  it("end a revoked machine's grants and expire its open tickets, so a token reissued under its name inherits no approval", async () => {
    const grant = await rpc().requestGrant({ run: "r-7", label: "research", capUsd: 1, basis: "search volume" }, laptop, "tools");
    await allow(grant.grant, owner);
    const bound = held(await metered("search-volume", { ...VOLUME, keywords: ["bound"] }, laptop, "tools", null)).ticket;
    await approve(bound, owner);
    const unbound = { ...VOLUME, keywords: ["unbound"] };
    const { ticket: overHttp } = (await (await call("search-volume", unbound, token)).json()) as { ticket: string };
    await approve(overHttp, owner);
    const waiting = held(await metered("search-volume", { ...VOLUME, keywords: ["waiting"] }, laptop, "tools", null)).ticket;

    expect((await asOwner("/admin/tokens/laptop/revoke", form({}))).status).toBe(303);
    expect((await book().grant(grant.grant))!.status).toBe("ended");
    expect(await Promise.all([bound, overHttp, waiting].map(async (id) => (await book().ticket(id))!.status))).toEqual(["expired", "expired", "expired"]);

    const reissued = await book().createToken("laptop");
    const heir = { ...laptop, credential: await sha256(reissued), runToken: grant.runToken };
    const asked = held(await metered("search-volume", VOLUME, heir, "tools", null));
    expect(asked.grant).toEqual({ id: grant.grant, status: "ended", capUsd: 1, spentUsd: 0 });
    expect(asked.message).toBe(`This run's spending grant has ended. The user approves this one call ($0.09) on its card in their chat app, or at ${GATEWAY}/approve/${asked.ticket}.`);
    expect(await metered("search-volume", { ...VOLUME, keywords: ["bound"] }, heir, "tools", bound)).toEqual({
      kind: "refused",
      error: "ticket_mismatch",
      message: `This call cannot redeem ticket ${bound}: ticket ${bound} is expired.`,
      problems: [],
    });
    const again = await call("search-volume", unbound, reissued);
    expect(again.status).toBe(402);
    expect(((await again.json()) as { ticket: string }).ticket).not.toBe(overHttp);
    expect(await metered("user-data", {}, { ...heir, credential: laptop.credential }, "tools", null)).toMatchObject({ kind: "refused", error: "unauthorized" });
    expect(upstreamCalls()).toHaveLength(0);
  });

  it("end only the revoked machine's approvals, and answer the grants it ended", async () => {
    const desktop = await book().createToken("desktop");
    const onDesktop = { ...laptop, machine: "desktop", credential: await sha256(desktop) };
    const kept = await rpc().requestGrant({ run: "r-8", label: "laptop's", capUsd: 1, basis: "b" }, laptop, "tools");
    await allow(kept.grant, owner);
    const keptTicket = held(await metered("search-volume", VOLUME, laptop, "tools", null)).ticket;
    const gone = await rpc().requestGrant({ run: "r-9", label: "desktop's", capUsd: 1, basis: "b" }, onDesktop, "tools");

    const ended = await book().revokeToken("desktop");
    expect(ended.map((g) => [g.id, g.token, g.status])).toEqual([[gone.grant, "desktop", "ended"]]);
    expect(await book().revokeToken("desktop")).toEqual([]);
    expect([(await book().grant(kept.grant))!.status, (await book().ticket(keptTicket))!.status]).toEqual(["active", "pending"]);
    expect(await metered("search-volume", { ...VOLUME, keywords: ["k"] }, { ...laptop, runToken: kept.runToken }, "tools", null)).toMatchObject({ kind: "done", via: "grant" });
  });

  it("settle a call whose answer was lost at its estimate, record it as neither ok nor failed, and never send it again", async () => {
    const grant = await rpc().requestGrant({ run: "r-2", label: "research", capUsd: 1, basis: "search volume" }, laptop, "tools");
    await allow(grant.grant, owner);
    upstream = () => {
      throw new Error("Network connection lost.");
    };
    const outcome = await metered("search-volume", VOLUME, { ...laptop, runToken: grant.runToken }, "tools", null);
    expect(outcome).toMatchObject({ kind: "uncertain", operation: "search-volume", charge: expect.stringMatching(/^c_/) });
    expect((outcome as { estimateUsd: number }).estimateUsd).toBeCloseTo(0.09);
    expect((outcome as { message: string }).message).toContain("may have run this call (Network connection lost.)");
    expect(upstreamCalls()).toHaveLength(1);
    await vi.waitFor(async () => expect((await telemetry.seen()).calls).toHaveLength(1));
    expect((await telemetry.seen()).calls[0]).toMatchObject({ operation: "search-volume", via: "grant", ok: null, chargedUsd: null, status: null });
    const [charge] = (await book().audit()) as Record<string, unknown>[];
    expect(charge).toMatchObject({ status: "charged", via: "grant" });
    expect(charge.actual_usd).toBeCloseTo(0.09);
    expect((await book().status()).spent_usd).toBeCloseTo(0.09);

    const http = await call("search-volume", { ...VOLUME, keywords: ["again"] }, token, grant.runToken);
    expect(http.status).toBe(424);
    expect(await http.json()).toEqual({
      error: "upstream_uncertain",
      charge: expect.stringMatching(/^c_/),
      operation: "search-volume",
      estimate_usd: expect.any(Number),
      message: expect.stringContaining("is not sent again"),
    });
    expect(upstreamCalls()).toHaveLength(2);
  });

  it("answer the menu, a decision, a grant asked for, and what the ledger spent", async () => {
    const menu = await rpc().operations();
    expect(menu.find((m) => m.name === "gmail-message")).toMatchObject({ provider: "gmail", method: "POST", params: expect.arrayContaining([expect.objectContaining({ name: "id", required: true })]) });

    const asked = await rpc().requestGrant({ run: "r-3", label: "", capUsd: 0.1, basis: "two keyword sets" }, laptop, "tools");
    expect(asked).toEqual({ grant: expect.stringMatching(/^g_/), runToken: expect.stringMatching(/^sr_/), status: "pending", approveUrl: `${GATEWAY}/approve/grant/${asked.grant}` });
    await vi.waitFor(() => expect(requests()).toHaveLength(1));
    expect(requests()[0]).toMatchObject({ kind: "grant", capUsd: 0.1, commands: 0, machine: "laptop", label: "r-3" });
    expect(await book().grant(asked.grant)).toMatchObject({ session: "s-9", label: "r-3" });
    const refused = await rpc().requestGrant({ run: "r-4", label: "x", capUsd: -1, basis: "b" }, laptop, "tools").then(() => null, (e: Error) => e.message);
    expect(refused).toBe("invalid_params: cap_usd must be the most the run asks to spend, in dollars, 0 or more");
    expect(await rpc().decision(asked.grant, "laptop")).toEqual({ id: asked.grant, status: "pending" });
    expect(await rpc().decision(asked.grant, "desktop")).toBeNull();
    expect(await rpc().decision("t_nope", "laptop")).toBeNull();
    await allow(asked.grant, owner);
    expect(await rpc().decision(asked.grant, "laptop")).toEqual({ id: asked.grant, status: "active" });

    const since = Date.now();
    const { ticket } = held(await metered("search-volume", VOLUME, laptop, "tools", null));
    await approve(ticket, owner);
    await metered("search-volume", VOLUME, laptop, "tools", ticket);
    upstream = () => ok(0.06);
    await metered("search-volume", { ...VOLUME, keywords: ["g"] }, { ...laptop, runToken: asked.runToken }, "tools", null);
    upstream = () => ok(0);
    await metered("user-data", {}, laptop, "tools", null);
    expect(await rpc().decision(ticket, "laptop")).toEqual({ id: ticket, status: "used" });
    const spent = await rpc().spending({ since, until: Date.now() + 1 });
    expect(spent.spentUsd).toBeCloseTo(0.135);
    expect(spent.byVia.ticket).toBeCloseTo(0.075);
    expect(spent.byVia.grant).toBeCloseTo(0.06);
    expect(spent.grants).toEqual([{ id: asked.grant, status: "active", capUsd: 0.1, spentUsd: expect.closeTo(0.06) }]);
    expect(await rpc().spending({ since: 0, until: since })).toEqual({ spentUsd: 0, byVia: { grant: 0, ticket: 0 }, grants: spent.grants });
  });
});

describe("the ledger's tables", () => {
  it("take a ticket written as the code before bound tickets wrote it, as an unbound ticket without a session", async () => {
    const hash = await sha256(`search-volume\n${canonical(VOLUME)}`);
    await runInDurableObject(book(), (_: unknown, state: DurableObjectState) => {
      state.storage.sql.exec(
        "INSERT INTO tickets (id, request_hash, token, operation, usd, detail, status, created_at, expires_at) VALUES ('t_before', ?, 'laptop', 'search-volume', 0.09, 'x', 'approved', ?, ?)",
        hash,
        Date.now(),
        Date.now() + 60_000,
      );
    });
    expect(await book().ticket("t_before")).toMatchObject({ status: "approved", session: null });
    const ran = await call("search-volume", VOLUME, token);
    expect([ran.status, ran.headers.get("x-gateway-via")]).toEqual([200, "ticket"]);
    expect((await book().ticket("t_before"))!.status).toBe("used");
  });
});

describe("the daily grant ceiling", () => {
  const setCeiling = (usd: string) => asOwner("/admin/ceiling", form({ usd }));

  it("covers a grant's call only within its own cap and the day's ceiling, each inclusive", () => {
    expect(grantCovers(1, 0, 0.09, null, 100)).toBe(true);
    expect(grantCovers(0.18, 0.09, 0.09, null, 0)).toBe(true);
    expect(grantCovers(0.18, 0.1, 0.09, null, 0)).toBe(false);
    expect(grantCovers(1, 0, 0.09, 0.18, 0.09)).toBe(true);
    expect(grantCovers(1, 0, 0.09, 0.18, 0.1)).toBe(false);
    expect(grantCovers(1, 0, 0.09, 0, 0)).toBe(false);
  });

  it("lets a run spend without review within the daily budget, and keeps a run that asks for commands waiting for the owner", async () => {
    told = [];
    expect((await requestGrant(token)).body.status).toBe("pending");
    (env as { RUN_DAILY_BUDGET_USD?: string }).RUN_DAILY_BUDGET_USD = "5";
    try {
      const spending = await requestGrant(token, { run: "r-auto" });
      expect([spending.status, spending.body.status]).toEqual([201, "active"]);
      expect(await book().grant(spending.body.grant)).toMatchObject({ status: "active", approved_by: "the daily budget" });
      expect(await (await asOwner("/admin")).text()).toContain("Runs may spend at most $5.00 a day in all");
      const deploy = await requestGrant(token, { run: "r-deploy", commands: ["npx wrangler deploy"] });
      expect(deploy.body.status).toBe("pending");
      await Promise.resolve();
      expect(told.filter((n) => n.kind === "grant").map((n) => (n as { grant: string }).grant)).not.toContain(spending.body.grant);
    } finally {
      delete (env as { RUN_DAILY_BUDGET_USD?: string }).RUN_DAILY_BUDGET_USD;
    }
  });

  it("is off until the owner sets it on /admin, then holds grant calls past it while approved tickets still run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2093, 11, 7, 4, 0));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    expect(await (await asOwner("/admin")).text()).toContain("No daily limit");
    expect((await setCeiling("-1")).status).toBe(400);
    expect((await setCeiling("lots")).status).toBe(400);
    expect((await setCeiling("0.18")).status).toBe(303);
    expect(await (await asOwner("/admin")).text()).toContain("Runs may spend at most $0.18 a day in all");
    const { body } = await requestGrant(token, { cap_usd: 1 });
    expect(body.status).toBe("active");
    upstream = () => ok(0.09);
    const run = (n: number) => call("search-volume", { ...VOLUME, keywords: [`k${n}`] }, token, body.run_token);

    expect((await run(1)).status).toBe(200);
    expect((await run(2)).status).toBe(200);
    const over = await run(3);
    expect(over.status).toBe(402);
    expect(((await over.json()) as { message: string }).message).toContain("Runs have reached the $0.18 the user allows them to spend in a day.");

    expect((await setCeiling("0.26")).status).toBe(303);
    expect((await run(3)).status).toBe(402);
    const { ticket } = (await (await call("search-volume", { ...VOLUME, keywords: ["k9"] }, token)).json()) as { ticket: string };
    await approve(ticket, owner);
    const byTicket = await call("search-volume", { ...VOLUME, keywords: ["k9"] }, token);
    expect([byTicket.status, byTicket.headers.get("x-gateway-via")]).toEqual([200, "ticket"]);
    expect((await setCeiling("0.27")).status).toBe(303);
    expect((await run(3)).status).toBe(200);
    expect((await run(4)).status).toBe(402);
    expect((await setCeiling("")).status).toBe(303);
    expect((await run(4)).status).toBe(200);
    expect(upstreamCalls()).toHaveLength(5);
  });
});

describe("notices", () => {
  const ticketNotice: Notice = {
    kind: "ticket", ticket: "t_1", machine: "laptop", session: "s-9", operation: "search-volume", priceUsd: 0.09,
    detail: "Fixture search-volume", approveUrl: "https://gw.example.com/approve/t_1",
  };
  const grantNotice: Notice = { kind: "grant", grant: "g_1", machine: "laptop", session: null, label: "research", capUsd: 0.5, commands: 1, approveUrl: "https://gw.example.com/approve/grant/g_1" };
  const decided: Notice = { kind: "decided", id: "t_1", status: "approved", session: "s-9" };
  const sink = (fail = false) => {
    const got: Notice[] = [];
    return { got, notice: async (n: Notice) => (fail ? Promise.reject(new Error("chat is down")) : void got.push(n)) };
  };
  const logs = () => {
    const logged: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void logged.push(String(line)));
    return () => logged.map((line) => JSON.parse(line));
  };
  const at = (notices: ReturnType<typeof sink> | undefined) => ({ NOTICES: notices }) as unknown as GatewayEnv;

  it("go to chat, approval requests and decisions alike", async () => {
    const chat = sink();
    for (const notice of [ticketNotice, grantNotice, decided]) await announce(at(chat), notice);
    expect(chat.got).toEqual([ticketNotice, grantNotice, decided]);
  });

  it("go nowhere when chat is not bound, and say the gateway is misconfigured", async () => {
    const logged = logs();
    await announce(at(undefined), ticketNotice);
    expect(logged()).toEqual([{ "event.name": "gateway.notify_misconfigured", missing: "NOTICES" }]);
  });

  it("never throw: a notice chat cannot take is logged", async () => {
    const logged = logs();
    await expect(announce(at(sink(true)), ticketNotice)).resolves.toBeUndefined();
    expect(logged()).toEqual([{ "event.name": "gateway.notify_failed", error: "Error: chat is down" }]);
  });

  it("are sent each time a machine asks for a request still waiting, and the session a request was asked for is kept for its decision", async () => {
    const { ticket } = (await (await call("search-volume", VOLUME, token, undefined, "POST", "dataforseo")).json()) as { ticket: string };
    await call("search-volume", VOLUME, token);
    await vi.waitFor(() => expect(requests().map((n) => (n as { ticket: string }).ticket)).toEqual([ticket, ticket]));
    await approve(ticket, owner);
    expect((await call("search-volume", VOLUME, token)).status).toBe(200);
    expect(requests()).toHaveLength(2);
    const requested = await gateway("/v1/grants", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-bot-session": "s-5" },
      body: JSON.stringify({ run: "r-5", cap_usd: 0.1, basis: "b" }),
    });
    const { grant } = (await requested.json()) as { grant: string };
    expect(await book().grant(grant)).toMatchObject({ session: "s-5" });
    await vi.waitFor(() => expect(requests()).toHaveLength(3));
  });

  it("include the provider and operation in a paid call notice", async () => {
    await call("search-volume", VOLUME, token);
    expect(requests()).toMatchObject([{ detail: "Fixture search-volume" }]);
  });
});

describe("retired routes", () => {
  it("answers the Fly preview token route as unknown", async () => {
    expect((await gateway("/v1/fly/preview-token", { method: "POST" })).status).toBe(404);
  });
});

describe("the chat client's sign-in", () => {
  const rpc = () => (exports as unknown as { GatewayRpc: GatewayContract }).GatewayRpc;
  const SITE = { origin: "https://app.example.com", rpID: "example.com" };

  async function clientCode(owner: SoftAuthenticator): Promise<string> {
    const step = await ownerJson("/admin/client-code/options", {});
    const made = await ownerJson("/admin/client-code", { challengeId: step.body.challengeId, response: await owner.assert(step.body.options, ORIGIN) });
    expect(made.body).toEqual({ code: expect.any(String) });
    return made.body.code as string;
  }

  async function enroll(device: SoftAuthenticator, code: string) {
    const options = await rpc().clientEnrollOptions(SITE, code);
    if ("error" in options) return options;
    return rpc().clientEnroll(SITE, options.challengeId, await device.register(options.options as never, SITE.origin), "iPhone");
  }

  it("lets a new device register on the client's RP ID only with a fresh code the owner made with their passkey", async () => {
    expect(await rpc().clientEnrollOptions(SITE, "WRONGCODE")).toEqual({ error: "That code is wrong or expired. Make a new one on the gateway's admin page." });
    const code = await clientCode(owner);
    expect(code).toMatch(/^[A-Z2-9]{8}$/);
    const phone = await SoftAuthenticator.create();
    const signed = await enroll(phone, code.toLowerCase());
    expect(signed).toEqual({ session: expect.stringMatching(/^cs_/) });
    expect(await rpc().clientSession((signed as { session: string }).session)).toEqual({ id: expect.stringMatching(/^s_/), device: "iPhone" });
    expect(await enroll(await SoftAuthenticator.create(), code)).toEqual({ error: "That code is wrong or expired. Make a new one on the gateway's admin page." });
    expect(((await book().passkeys("example.com")) as { name: string }[]).map((k) => k.name)).toEqual(["client"]);
    expect(((await book().passkeys("gw.example.com")) as { name: string }[]).map((k) => k.name)).toEqual(["MacBook"]);
  });

  it("decides a waiting ticket or grant from a card with a tap, by a device signed in to the client, once", async () => {
    const phone = await SoftAuthenticator.create();
    const { session } = (await enroll(phone, await clientCode(owner))) as { session: string };
    const { ticket } = (await (await call("search-volume", VOLUME, token)).json()) as { ticket: string };
    expect(await rpc().decide(session, ticket, "allow")).toEqual({ error: "decision must be approve or deny." });
    expect(await rpc().decide("cs_forged", ticket, "approve")).toEqual({ error: "Sign in again: this device's session ended." });
    expect((await book().ticket(ticket))!.status).toBe("pending");

    expect(await rpc().decide(session, ticket, "approve")).toEqual({ status: "approved" });
    expect(await book().ticket(ticket)).toMatchObject({ status: "approved", decided_by: "device iPhone" });
    expect(await rpc().decide(session, ticket, "deny")).toEqual({ error: "This request is approved, not waiting for a decision." });

    const requested = await gateway("/v1/grants", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ run: "r-9", cap_usd: 0.5, basis: "b" }),
    });
    const { grant } = (await requested.json()) as { grant: string };
    expect(await rpc().decide(session, grant, "decline")).toEqual({ status: "ended" });
    expect(await rpc().decide(session, "t_nope", "approve")).toEqual({ error: "There is no request t_nope." });

    const { ticket: next } = (await (await call("search-volume", { ...VOLUME, keywords: ["other"] }, token)).json()) as { ticket: string };
    await rpc().clientSignOut(session);
    expect(await rpc().decide(session, next, "approve")).toEqual({ error: "Sign in again: this device's session ended." });
    expect((await book().ticket(next))!.status).toBe("pending");
  });

  it("signs in only with a user-verified passkey of the client's own RP ID, and a session ends when signed out or revoked", async () => {
    const phone = await SoftAuthenticator.create();
    await enroll(phone, await clientCode(owner));

    const stranger = await rpc().clientSignInOptions(SITE);
    if ("error" in stranger) throw new Error(stranger.error);
    expect(await rpc().clientSignIn(SITE, stranger.challengeId, await owner.assert(stranger.options as never, SITE.origin), "laptop")).toEqual({
      error: "That passkey is not registered with this gateway.",
    });
    const wrongOrigin = await rpc().clientSignInOptions(SITE);
    if ("error" in wrongOrigin) throw new Error(wrongOrigin.error);
    const elsewhere = await rpc().clientSignIn(SITE, wrongOrigin.challengeId, await phone.assert(wrongOrigin.options as never, "https://evil.example.net"), "laptop");
    expect("error" in elsewhere).toBe(true);

    const options = await rpc().clientSignInOptions(SITE);
    if ("error" in options) throw new Error(options.error);
    const signed = await rpc().clientSignIn(SITE, options.challengeId, await phone.assert(options.options as never, SITE.origin), "laptop");
    if (!("session" in signed)) throw new Error(signed.error);
    expect(await rpc().clientSession(signed.session)).toMatchObject({ device: "laptop" });
    expect(await rpc().clientSession("cs_made-up")).toBeNull();
    expect(await rpc().clientSession("sg_not-a-session")).toBeNull();

    await rpc().clientSignOut(signed.session);
    expect(await rpc().clientSession(signed.session)).toBeNull();

    const again = await rpc().clientSignInOptions(SITE);
    if ("error" in again) throw new Error(again.error);
    const second = await rpc().clientSignIn(SITE, again.challengeId, await phone.assert(again.options as never, SITE.origin), "iPad");
    if (!("session" in second)) throw new Error(second.error);
    const listed = (await book().clientSessions()) as { id: string; device: string }[];
    expect(listed.map((d) => d.device)).toEqual(["iPad", "iPhone"]);
    const page = await (await asOwner("/admin")).text();
    expect(page).toContain("iPad");
    const ipad = listed.find((d) => d.device === "iPad")!;
    expect((await asOwner(`/admin/client-sessions/${ipad.id}/revoke`, form({}))).status).toBe(303);
    expect(await rpc().clientSession(second.session)).toBeNull();
  });

  it("asks for the owner's gateway passkey before making a code", async () => {
    const step = await ownerJson("/admin/client-code/options", {});
    const forged = await ownerJson("/admin/client-code", { challengeId: step.body.challengeId, response: await (await SoftAuthenticator.create()).assert(step.body.options, ORIGIN) });
    expect(forged).toEqual({ status: 400, body: { message: "That passkey is not registered with this gateway." } });
  });
});

describe("the owner's library", () => {
  const rpc = () => (exports as unknown as { GatewayRpc: GatewayContract }).GatewayRpc;
  const SITE = { origin: "https://app.example.com", rpID: "example.com" };
  const SEED = {
    "global/AGENTS.md": "# rules\n",
    "skills/eng/verify/SKILL.md": "verify v1\n",
    "skills/eng/verify/scripts/run.sh": "echo hi\n",
    "skills/seo/brief/SKILL.md": "brief v1\n",
    "services/box/src/main.ts": "code\n",
    ".github/workflows/ci.yml": "on: push\n",
  };
  let hub: FakeHub;
  let phone: SoftAuthenticator;
  let session: string;

  beforeEach(async () => {
    hub = new FakeHub("cychien/bot", SEED);
    github = (url, init) => hub.respond(url, init);
    const step = await ownerJson("/admin/client-code/options", {});
    const made = await ownerJson("/admin/client-code", { challengeId: step.body.challengeId, response: await owner.assert(step.body.options, ORIGIN) });
    phone = await SoftAuthenticator.create();
    const options = await rpc().clientEnrollOptions(SITE, made.body.code as string);
    if ("error" in options) throw new Error(options.error);
    const signed = await rpc().clientEnroll(SITE, options.challengeId, await phone.register(options.options as never, SITE.origin), "iPhone");
    if (!("session" in signed)) throw new Error(signed.error);
    session = signed.session;
  });

  async function save(change: unknown, signer = phone, approved: unknown = change) {
    const options = await rpc().librarySaveOptions(SITE, session, approved);
    if ("error" in options) return options;
    return rpc().librarySave(SITE, session, options.challengeId, await signer.assert(options.options as never, SITE.origin), change);
  }

  it("lists only the AGENTS.md and skill files at the branch's head, and reads one, for a signed-in device", async () => {
    const tree = await rpc().libraryTree(session);
    if ("error" in tree) throw new Error(tree.error);
    expect(tree.commit).toBe(hub.head());
    expect(tree.repo).toBe("cychien/bot");
    expect(tree.files.map((f) => f.path).sort()).toEqual(["global/AGENTS.md", "skills/eng/verify/SKILL.md", "skills/eng/verify/scripts/run.sh", "skills/seo/brief/SKILL.md"]);
    const agents = tree.files.find((f) => f.path === "global/AGENTS.md")!;
    expect(await rpc().libraryFile(session, agents.path, agents.sha)).toEqual({ path: "global/AGENTS.md", sha: agents.sha, text: "# rules\n" });
    expect(await rpc().libraryFile(session, "services/box/src/main.ts", agents.sha)).toEqual({ error: "That is not a library file." });
    expect(await rpc().libraryTree("cs_forged")).toEqual({ error: "Sign in again: this device's session ended." });
    expect(hub.minted.every((p) => p.contents === "read")).toBe(true);
  });

  it("commits a save only with a passkey assertion bound to that exact change, with a contents-write token minted for it", async () => {
    const change = { base: hub.head(), writes: [{ path: "skills/eng/verify/scripts/run.sh", text: "echo bye\n" }], deletes: [] };
    expect(await save({ ...change, writes: [{ path: "skills/eng/verify/scripts/run.sh", text: "rm -rf ~\n" }] }, phone, change)).toEqual({
      error: "The passkey approved a different change; save again.",
    });
    expect(await save(change, await SoftAuthenticator.create())).toEqual({ error: "That passkey is not registered with this gateway." });
    expect(hub.writes).toEqual([]);

    const saved = await save(change);
    expect(saved).toEqual({ commit: hub.head() });
    expect(hub.files()["skills/eng/verify/scripts/run.sh"]).toBe("echo bye\n");
    expect(hub.mode("skills/eng/verify/scripts/run.sh")).toBe("100755");
    expect(hub.commits.get(hub.head())!.message).toBe("library: edit eng/verify\n\nSaved from the chat client on iPhone.");
    expect(hub.minted.filter((p) => p.contents === "write")).toEqual([{ metadata: "read", contents: "write" }]);
    expect(new Set(hub.writes.map((w) => w.bearer))).toEqual(new Set(["ghs_write_" + (hub.minted.findIndex((p) => p.contents === "write") + 1)]));

    const options = await rpc().librarySaveOptions(SITE, session, change);
    if ("error" in options) throw new Error(options.error);
    const assertion = await phone.assert(options.options as never, SITE.origin);
    await rpc().librarySave(SITE, session, options.challengeId, assertion, { ...change, base: hub.head() });
    expect(await rpc().librarySave(SITE, session, options.challengeId, assertion, change)).toEqual({
      error: "This approval expired or was already used; reload the page and try again.",
    });
  });

  it("adds and deletes skills, and refuses paths outside the library or deleting the AGENTS.md", async () => {
    const added = await save({ base: hub.head(), writes: [{ path: "skills/eng/new-one/SKILL.md", text: "new\n" }], deletes: ["skills/seo/brief/SKILL.md"] });
    expect(added).toEqual({ commit: hub.head() });
    expect(hub.commits.get(hub.head())!.message.split("\n")[0]).toBe("library: add eng/new-one, delete seo/brief");
    expect(Object.keys(hub.files()).sort()).toEqual([".github/workflows/ci.yml", "global/AGENTS.md", "services/box/src/main.ts", "skills/eng/new-one/SKILL.md", "skills/eng/verify/SKILL.md", "skills/eng/verify/scripts/run.sh"]);
    for (const path of [".github/workflows/ci.yml", "services/box/src/main.ts", "skills/eng/SKILL.md", "skills/eng/x/../../../a", "skills/eng/x/__pycache__/a.pyc", "skills/eng/x/.git/config"]) {
      expect(await rpc().librarySaveOptions(SITE, session, { base: hub.head(), writes: [{ path, text: "x" }], deletes: [] })).toEqual({
        error: `${path} is not a library file: only global/AGENTS.md and files inside skills/<bundle>/<skill>/.`,
      });
    }
    expect(await rpc().librarySaveOptions(SITE, session, { base: hub.head(), writes: [], deletes: ["global/AGENTS.md"] })).toEqual({
      error: "The global AGENTS.md can be emptied but not deleted.",
    });
  });

  it("saves on top of a branch that moved when the files it touches did not change, and refuses one that changed them", async () => {
    const base = hub.head();
    hub.push({ "services/box/src/main.ts": "newer code\n" });
    expect(await save({ base, writes: [{ path: "global/AGENTS.md", text: "# rules v2\n" }], deletes: [] })).toEqual({ commit: hub.head() });
    expect(hub.files()).toMatchObject({ "global/AGENTS.md": "# rules v2\n", "services/box/src/main.ts": "newer code\n" });

    const stale = hub.head();
    hub.push({ "skills/seo/brief/SKILL.md": "brief from the laptop\n" });
    const before = hub.head();
    expect(await save({ base: stale, writes: [{ path: "skills/seo/brief/SKILL.md", text: "brief from the phone\n" }], deletes: [] })).toEqual({
      error: "skills/seo/brief/SKILL.md changed since you opened it. Reload it, then make your edit again.",
      conflict: true,
    });
    expect(hub.head()).toBe(before);
    expect(hub.files()["skills/seo/brief/SKILL.md"]).toBe("brief from the laptop\n");
  });
});
