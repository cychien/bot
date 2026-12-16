import { applyD1Migrations, env, reset, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectUrl, grantedProducts, rawMail, readGoogleState, signGoogleState } from "../src/connectors/google";
import { readLinkState } from "../src/connectors/github";
import type { OnBehalf } from "../src/contract";
import { FOUNDER, type BotId } from "../src/identity";
import { ledger } from "../src/ledger";
import { issueBotToken } from "../src/tokens";
import { sha256 } from "../src/util";
import { vault } from "../src/vault";

const ORIGIN = "https://gw.example.com";
const realFetch = globalThis.fetch;
const rpc = exports.GatewayRpc;
const AUTH = "https://www.googleapis.com/auth";
const ALL = `openid email ${AUTH}/gmail.readonly ${AUTH}/gmail.send ${AUTH}/calendar.readonly ${AUTH}/drive.readonly`;
let clock = Date.UTC(2093, 11, 7, 1, 0, 0);

type Sent = { url: string; method: string; auth: string | null; body: string };
let sent: Sent[] = [];
let grantedScope = ALL;
let refreshAnswer: Record<string, unknown> = { access_token: "ya29.minted", expires_in: 3600 };

function fakeGoogle(one: Sent): Response {
  const { url } = one;
  if (url === "https://oauth2.googleapis.com/token") {
    const form = new URLSearchParams(one.body);
    if (form.get("grant_type") === "authorization_code") {
      if (form.get("code") === "no-refresh") return Response.json({ access_token: "ya29.first", scope: grantedScope });
      return form.get("code") === "good" ? Response.json({ access_token: "ya29.first", refresh_token: "1//refresh-secret", scope: grantedScope }) : Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    return Response.json(refreshAnswer, { status: refreshAnswer.access_token ? 200 : 400 });
  }
  if (url === "https://openidconnect.googleapis.com/v1/userinfo") return Response.json({ sub: "1077", email: "ana@example.com" });
  if (url.startsWith("https://gmail.googleapis.com/gmail/v1/users/me/messages?")) return Response.json({ messages: [{ id: "m1", threadId: "t1" }] });
  if (url === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send") return Response.json({ id: "m2", threadId: "t1" });
  if (url.startsWith("https://www.googleapis.com/calendar/v3/calendars/primary/events?")) return Response.json({ items: [{ summary: "Prune the roses" }] });
  return Response.json({ error: `unmocked ${one.method} ${url}` }, { status: 500 });
}

function gateway(path: string) {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual" }));
}

async function connected(code = "good", bot = "garden"): Promise<Response> {
  const session = await ledger(env).createClientSession("phone");
  const { connectUrl: url } = (await rpc.googleLinks(session, bot)) as { connectUrl: string };
  const state = new URL(url).searchParams.get("state")!;
  return gateway(`/hooks/google/connected?code=${code}&state=${encodeURIComponent(state)}`);
}

async function asBot(bot: string): Promise<OnBehalf> {
  const issued = await issueBotToken(env, { account: FOUNDER, bot: bot as BotId });
  if ("error" in issued) throw new Error(issued.message);
  return { account: FOUNDER, machine: bot, credential: await sha256(issued.token), session: null, agent: "claude", runToken: null };
}

beforeEach(async () => {
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  sent = [];
  grantedScope = ALL;
  refreshAnswer = { access_token: "ya29.minted", expires_in: 3600 };
  clock += 3600_000 * 24;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  Object.assign(env, { GOOGLE_CLIENT_ID: "client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "client-secret" });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    if (!/^https:\/\/([a-z0-9]+\.)?(googleapis|google)\.com\//.test(request.url)) return realFetch(input, init);
    const one: Sent = { url: request.url, method: request.method, auth: request.headers.get("authorization"), body: request.body ? await request.text() : "" };
    sent.push(one);
    return fakeGoogle(one);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  Object.assign(env, { GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined });
  await reset();
});

describe("granting Google", () => {
  it("asks for lasting access to Gmail, Calendar, and Drive with a state only Google's redirect may carry", async () => {
    const url = new URL(connectUrl(env, ORIGIN, "st")!);
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "client.apps.googleusercontent.com",
      redirect_uri: "https://gw.example.com/hooks/google/connected",
      response_type: "code",
      scope: ALL,
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      state: "st",
    });
    const state = await signGoogleState(env, { account: FOUNDER, bot: "garden" as BotId, expiresAt: clock + 1000 });
    expect(await readGoogleState(env, state, clock)).toEqual({ account: FOUNDER, bot: "garden", expiresAt: clock + 1000 });
    expect(await readLinkState(env, state, clock)).toBeNull();
    expect(grantedProducts(`openid ${AUTH}/gmail.readonly ${AUTH}/calendar.readonly`)).toEqual(["calendar"]);
  });

  it("links the account the person granted, keeps its refresh token sealed, and sends them back to pick", async () => {
    expect(await (await gateway("/hooks/google/connected?code=good&state=abc.def")).text()).toContain("This link is not one Bucky made");
    expect(await (await connected("bad")).text()).toContain("Google did not accept the sign-in.");
    expect(await (await connected("no-refresh")).text()).toContain("Google did not give Bucky lasting access.");

    grantedScope = `openid email ${AUTH}/gmail.readonly ${AUTH}/gmail.send ${AUTH}/calendar.readonly`;
    const done = await connected();
    expect([done.status, done.headers.get("location")]).toEqual([302, "https://app.example.com/bots/garden/info?google=1077"]);
    const session = await ledger(env).createClientSession("phone");
    expect(((await rpc.googleLinks(session, "garden")) as { links: unknown[] }).links).toEqual([{ subject: "1077", label: "ana@example.com", products: ["gmail", "calendar"] }]);
    const stored = await runInDurableObject(vault(env, FOUNDER), (_, state) => state.storage.sql.exec("SELECT sealed FROM google_links").toArray());
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain("refresh-secret");

    expect(await rpc.googleAttach(session, "garden", "1077", ["drive"])).toEqual({ error: "ana@example.com did not give Bucky Google Drive. Connect Google again and allow it." });
    expect(await rpc.googleAttach(session, "garden", "1077", [])).toEqual({ error: "Pick at least one of Gmail, Calendar, and Drive." });
    expect(await rpc.googleAttach(session, "garden", "1077", ["calendar", "gmail"])).toEqual({ subject: "1077", label: "ana@example.com", products: ["gmail", "calendar"] });
    expect(await rpc.googleConnection(session, "garden")).toEqual({ subject: "1077", label: "ana@example.com", products: ["gmail", "calendar"] });
    expect(await rpc.googleConnection(session, "seo")).toBeNull();
  });
});

describe("a bot's Google calls", () => {
  it("runs on the account's grant only for the products the bot was given, minting one access token for many calls", async () => {
    const garden = await asBot("garden");
    expect(await rpc.call("gmail-search", { q: "from:ana" }, garden, "tools", null)).toMatchObject({
      kind: "refused",
      error: "not_connected",
      message: "This bot has no Google connector. The owner adds one in its settings to give it Gmail.",
    });
    await connected();
    const session = await ledger(env).createClientSession("phone");
    await rpc.googleAttach(session, "garden", "1077", ["gmail"]);
    sent = [];

    expect(await rpc.call("gmail-search", { q: "from:ana newer_than:2d", max_results: 5 }, garden, "tools", null)).toMatchObject({ kind: "done", ok: true, body: { messages: [{ id: "m1", threadId: "t1" }] } });
    expect(await rpc.call("gmail-send", { to: ["ana@example.com"], subject: "Roses", text: "Pruned today.", thread_id: "t1", in_reply_to: "<a@mail>" }, garden, "tools", null)).toMatchObject({ kind: "done", ok: true });
    expect(sent.map((s) => [s.method, s.url, s.auth])).toEqual([
      ["POST", "https://oauth2.googleapis.com/token", null],
      ["GET", "https://gmail.googleapis.com/gmail/v1/users/me/messages?q=from%3Aana+newer_than%3A2d&maxResults=5", "Bearer ya29.minted"],
      ["POST", "https://gmail.googleapis.com/gmail/v1/users/me/messages/send", "Bearer ya29.minted"],
    ]);
    expect(new URLSearchParams(sent[0]!.body).get("refresh_token")).toBe("1//refresh-secret");
    const mail = JSON.parse(sent[2]!.body) as { raw: string; threadId: string };
    expect(mail.threadId).toBe("t1");
    const decoded = atob(mail.raw.replace(/-/g, "+").replace(/_/g, "/"));
    expect(decoded.split("\r\n\r\n")[0]).toBe(
      ["To: ana@example.com", "Subject: Roses", "In-Reply-To: <a@mail>", "References: <a@mail>", "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64"].join("\r\n"),
    );
    expect(atob(decoded.split("\r\n\r\n")[1]!)).toBe("Pruned today.");

    expect(await rpc.call("calendar-events", { time_min: "2093-12-07T00:00:00Z" }, garden, "tools", null)).toMatchObject({
      kind: "refused",
      error: "not_connected",
      message: "This bot's Google connector does not include Google Calendar. The owner adds it in its settings.",
    });
    expect(await rpc.call("gmail-search", {}, await asBot("seo"), "tools", null)).toMatchObject({ kind: "refused", error: "not_connected" });
    expect(await rpc.call("calendar-events", { time_min: "2093-12-07T00:00:00" }, garden, "tools", null)).toMatchObject({
      kind: "refused",
      error: "invalid_params",
      problems: ["time_min: must be a time with its offset, such as 2026-12-17T09:00:00+08:00"],
    });

    expect(await rpc.googleDetach(session, "garden")).toEqual({ ok: true });
    expect(await rpc.call("gmail-search", {}, garden, "tools", null)).toMatchObject({ kind: "refused", error: "not_connected" });
  });

  it("says when Google no longer accepts the grant, and nothing runs", async () => {
    await connected();
    const session = await ledger(env).createClientSession("phone");
    await rpc.googleAttach(session, "garden", "1077", ["gmail"]);
    refreshAnswer = { error: "invalid_grant" };
    expect(await rpc.call("gmail-search", {}, await asBot("garden"), "tools", null)).toMatchObject({
      kind: "refused",
      error: "not_connected",
      message: "Google no longer accepts this account's grant. The owner connects Google again in the bot's settings.",
    });
    expect(sent.some((s) => s.url.startsWith("https://gmail.googleapis.com"))).toBe(false);
  });

  it("writes a header that is not ASCII as an encoded word", () => {
    const raw = rawMail({ to: ["a@b.co"], cc: ["c@d.co"], subject: "玫瑰", text: "好", inReplyTo: null });
    const decoded = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    expect(decoded.split("\r\n").slice(0, 3)).toEqual(["To: a@b.co", "Cc: c@d.co", `Subject: =?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode("玫瑰")))}?=`]);
  });
});
