import { applyD1Migrations, createExecutionContext, env, reset, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectUrl, grantedProducts, mailHappening, mailText, pushedMail, rawMail, readGoogleState, signGoogleState, soonHappening, verifyPush } from "../src/connectors/google";
import type { ConnectionHealth, ConnectorEvent } from "../src/connector";
import { googleDelivered, googlePushed } from "../src/hooks";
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
let historyAnswer: Record<string, unknown> = {};
let firstAnswer: Record<string, unknown> = {};
let watchAnswer: () => Response = () => Response.json({ historyId: "100", expiration: String(clock + 7 * 86_400_000) });
let mailAnswer: (id: string) => Response = (id) => Response.json({ ...NEW_MAIL, id });
let calendarItems: unknown[] = [{ summary: "Prune the roses" }];
let person = { sub: "1077", email: "ana@example.com" };
let revokeAnswer: () => Response = () => Response.json({});
let pushKeys: CryptoKeyPair;
let pushJwk: JsonWebKey;
const PUSH = { GOOGLE_PUSH_TOPIC: "projects/bucky/topics/gmail", GOOGLE_PUSH_AUDIENCE: "https://gw.example.com/hooks/google", GOOGLE_PUSH_ACCOUNT: "push@bucky.iam.gserviceaccount.com" };
const NEW_MAIL = {
  id: "m7",
  threadId: "t7",
  labelIds: ["INBOX", "UNREAD"],
  snippet: "Can you prune them? It&#39;s late",
  payload: { headers: [{ name: "From", value: "Bea Roe <Bea@Example.com>" }, { name: "To", value: "ana@example.com" }, { name: "Subject", value: "Roses" }, { name: "Message-ID", value: "<r7@mail>" }, { name: "Authentication-Results", value: "mx.google.com; dkim=pass header.i=@example.com; spf=pass; dmarc=pass (p=NONE) header.from=example.com" }] },
};

function fakeGoogle(one: Sent): Response {
  const { url } = one;
  if (url === "https://oauth2.googleapis.com/token") {
    const form = new URLSearchParams(one.body);
    if (form.get("grant_type") === "authorization_code") {
      if (form.get("code") === "no-refresh") return Response.json({ access_token: "ya29.first", scope: grantedScope });
      return form.get("code") === "good" ? Response.json({ access_token: "ya29.first", refresh_token: "1//refresh-secret", scope: grantedScope, ...firstAnswer }) : Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    return Response.json(refreshAnswer, { status: refreshAnswer.access_token ? 200 : 400 });
  }
  if (url === "https://openidconnect.googleapis.com/v1/userinfo") return Response.json(person);
  if (url.startsWith("https://gmail.googleapis.com/gmail/v1/users/me/messages?")) return Response.json({ messages: [{ id: "m1", threadId: "t1" }] });
  if (url === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send") return Response.json({ id: "m2", threadId: "t1" });
  if (url.startsWith("https://www.googleapis.com/calendar/v3/calendars/primary/events?")) return Response.json({ items: calendarItems });
  if (url === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [{ ...pushJwk, kid: "k1" }] });
  if (url === "https://gmail.googleapis.com/gmail/v1/users/me/watch") return watchAnswer();
  if (url === "https://gmail.googleapis.com/gmail/v1/users/me/stop") return new Response(null, { status: 204 });
  if (url === "https://oauth2.googleapis.com/revoke") return revokeAnswer();
  if (url.startsWith("https://gmail.googleapis.com/gmail/v1/users/me/history?")) return Response.json(historyAnswer);
  const mail = /\/gmail\/v1\/users\/me\/messages\/(m\d+)\?/.exec(url);
  if (mail) return mailAnswer(mail[1]!);
  return Response.json({ error: `unmocked ${one.method} ${url}` }, { status: 500 });
}

function gateway(path: string) {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual" }));
}

async function connected(code = "good", bot = "garden", app = false): Promise<Response> {
  const session = await ledger(env).createClientSession("phone");
  const { connectUrl: url } = (await rpc.googleLinks(session, bot, undefined, app)) as { connectUrl: string };
  const state = new URL(url).searchParams.get("state")!;
  return gateway(`/hooks/google/connected?code=${code}&state=${encodeURIComponent(state)}`);
}

async function asBot(bot: string): Promise<OnBehalf> {
  const issued = await issueBotToken(env, { account: FOUNDER, bot: bot as BotId });
  return { account: FOUNDER, machine: bot, credential: await sha256(issued.token), session: null, agent: "claude", runToken: null };
}

beforeAll(async () => {
  pushKeys = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  pushJwk = (await crypto.subtle.exportKey("jwk", pushKeys.publicKey)) as JsonWebKey;
});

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
  Object.assign(env, { GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined, GOOGLE_PUSH_TOPIC: undefined, GOOGLE_PUSH_AUDIENCE: undefined, GOOGLE_PUSH_ACCOUNT: undefined, NOTICES: undefined });
  historyAnswer = {};
  firstAnswer = {};
  watchAnswer = () => Response.json({ historyId: "100", expiration: String(clock + 7 * 86_400_000) });
  mailAnswer = (id) => Response.json({ ...NEW_MAIL, id });
  calendarItems = [{ summary: "Prune the roses" }];
  person = { sub: "1077", email: "ana@example.com" };
  revokeAnswer = () => Response.json({});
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

  it("asks only for the products the owner picked before going to Google", async () => {
    const session = await ledger(env).createClientSession("phone");
    const { connectUrl: url } = (await rpc.googleLinks(session, "garden", ["drive", "gmail"])) as { connectUrl: string };
    expect(new URL(url).searchParams.get("scope")).toBe(`openid email ${AUTH}/gmail.readonly ${AUTH}/gmail.send ${AUTH}/drive.readonly`);
    expect(await rpc.googleLinks(session, "garden", [])).toEqual({ error: "Pick Gmail, Calendar, or Drive." });
    expect(await rpc.googleLinks(session, "garden", ["photos"])).toEqual({ error: "Pick Gmail, Calendar, or Drive." });
  });

  it("links the account the person granted, keeps its refresh token sealed, and sends them back to pick", async () => {
    expect(await (await gateway("/hooks/google/connected?code=good&state=abc.def")).text()).toContain("This link is not one Bucky made");
    expect(await (await connected("bad")).text()).toContain("Google did not accept the sign-in.");
    expect(await (await connected("no-refresh")).text()).toContain("Google did not give Bucky lasting access.");

    grantedScope = `openid email ${AUTH}/gmail.readonly ${AUTH}/gmail.send ${AUTH}/calendar.readonly`;
    const done = await connected();
    expect([done.status, done.headers.get("location")]).toEqual([302, "https://app.example.com/bots/garden/info?section=connections&google=1077"]);
    expect((await connected("good", "garden", true)).headers.get("location")).toBe("bucky://connected?bot=garden&google=1077");
    const session = await ledger(env).createClientSession("phone");
    expect(((await rpc.googleLinks(session, "garden")) as { links: unknown[] }).links).toEqual([{ subject: "1077", label: "ana@example.com", products: ["gmail", "calendar"], ended: false }]);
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
  it("uses the Ledger bot binding for Workspace calls and refuses the revoked machine", async () => {
    const session = await ledger(env).createClientSession("phone");
    await connected();
    await rpc.googleAttach(session, "garden", "1077", ["gmail"]);
    const machine = "spare-1111111111";
    const token = await ledger(env).createToken(machine, "garden");
    const caller = { account: FOUNDER, machine, credential: await sha256(token), session: null, agent: null, runToken: null };
    expect(await rpc.call("gmail-search", {}, caller, "tools", null)).toMatchObject({ kind: "done", ok: true });
    await asBot(machine);
    await ledger(env).revokeToken(machine);
    sent = [];
    expect(await rpc.call("gmail-search", {}, caller, "tools", null)).toMatchObject({ kind: "refused", error: "unauthorized" });
    expect(sent).toEqual([]);
  });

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

  it("gives a Google account's access back once no bot uses it", async () => {
    Object.assign(env, PUSH, { NOTICES: { trigger: async () => [], connectionStands: async () => true } });
    const session = await ledger(env).createClientSession("phone");
    const links = async () => ((await rpc.googleLinks(session, "garden")) as { links: { subject: string }[] }).links.map((l) => l.subject);
    const mailboxes = async () => (await env.DIRECTORY.prepare("SELECT external FROM routes WHERE provider = 'google'").all()).results;
    const toGoogle = () => sent.map((s) => [new URL(s.url).pathname, new URLSearchParams(s.body).get("token")]).filter(([path]) => /stop$|revoke$/.test(path!));
    await connected();
    await rpc.googleAttach(session, "garden", "1077", ["gmail"]);
    await rpc.googleAttach(session, "seo", "1077", ["drive"]);
    await runDurableObjectAlarm(vault(env, FOUNDER));
    sent = [];

    await rpc.googleDetach(session, "seo");
    expect([await links(), toGoogle()]).toEqual([["1077"], []]);
    expect(await rpc.call("gmail-search", {}, await asBot("garden"), "tools", null)).toMatchObject({ kind: "done", ok: true });

    await rpc.googleDetach(session, "garden");
    expect(toGoogle()).toEqual([["/gmail/v1/users/me/stop", null], ["/revoke", "1//refresh-secret"]]);
    expect([await links(), await mailboxes()]).toEqual([[], []]);
    expect(await runInDurableObject(vault(env, FOUNDER), (_, state) => state.storage.sql.exec("SELECT * FROM google_links").toArray())).toEqual([]);
  });

  it("gives access back when its last bot is deleted or moves to another Google account, and even when Google does not answer", async () => {
    const session = await ledger(env).createClientSession("phone");
    const links = async () => ((await rpc.googleLinks(session, "garden")) as { links: { subject: string }[] }).links.map((l) => l.subject);
    const revoked = () => sent.filter((s) => s.url === "https://oauth2.googleapis.com/revoke").length;
    await connected();
    await rpc.googleAttach(session, "garden", "1077", ["gmail"]);
    person = { sub: "2088", email: "ana.roe@example.com" };
    await connected();
    expect(await links()).toEqual(["1077", "2088"]);
    await rpc.googleAttach(session, "garden", "2088", ["gmail"]);
    expect([await links(), revoked()]).toEqual([["2088"], 1]);

    revokeAnswer = () => { throw new TypeError("Network connection lost."); };
    await vault(env, FOUNDER).endBot("garden" as BotId, FOUNDER);
    expect([await links(), revoked()]).toEqual([[], 2]);
  });

  it("gives access back a day later when it was given to no bot", async () => {
    const session = await ledger(env).createClientSession("phone");
    const left = async () => [((await rpc.googleLinks(session, "garden")) as { links: unknown[] }).links.length, sent.filter((s) => s.url === "https://oauth2.googleapis.com/revoke").length];
    await connected();
    await runDurableObjectAlarm(vault(env, FOUNDER));
    expect(await left()).toEqual([1, 0]);
    expect(await runInDurableObject(vault(env, FOUNDER), (_, state) => state.storage.getAlarm())).toBe(clock + 24 * 3_600_000);
    clock += 24 * 3_600_000;
    await runDurableObjectAlarm(vault(env, FOUNDER));
    expect(await left()).toEqual([0, 1]);
  });

  it("sends no mail from a run that must ask the owner first, or while it cannot tell", async () => {
    await connected();
    await rpc.googleAttach(await ledger(env).createClientSession("phone"), "garden", "1077", ["gmail"]);
    const garden = { ...(await asBot("garden")), session: "run-1" };
    const mustAsk = vi.fn(async () => true);
    Object.assign(env, { NOTICES: { mustAsk } });
    const mail = { to: ["ana@example.com"], subject: "Roses", text: "Ten, please." };
    const send = () => rpc.call("gmail-send", mail, garden, "tools", null);

    expect(await send()).toMatchObject({ kind: "refused", error: "needs_owner", message: expect.stringMatching(/^Nothing was sent or changed\. Others set this run off/) });
    expect(mustAsk).toHaveBeenCalledExactlyOnceWith("owner", "garden", "run-1");
    expect(await rpc.call("gmail-search", { q: "from:ana" }, garden, "tools", null)).toMatchObject({ kind: "done", ok: true });
    expect(mustAsk).toHaveBeenCalledOnce();
    mustAsk.mockRejectedValueOnce(new Error("The RPC receiver does not implement the method"));
    expect(await send()).toMatchObject({ kind: "refused", error: "upstream_unreachable" });
    expect(sent.some((s) => s.url.endsWith("/messages/send"))).toBe(false);
    mustAsk.mockResolvedValueOnce(false);
    expect(await send()).toMatchObject({ kind: "done", ok: true });
  });

  it("says when Google no longer accepts the grant, and nothing runs", async () => {
    await connected();
    const session = await ledger(env).createClientSession("phone");
    await rpc.googleAttach(session, "garden", "1077", ["gmail"]);
    refreshAnswer = { error: "invalid_grant" };
    expect(await rpc.call("gmail-search", {}, await asBot("garden"), "tools", null)).toMatchObject({
      kind: "refused",
      error: "not_connected",
      message: "Google no longer lets this bot in. Ask the owner to connect it again: request_connector with id and provider google.",
    });
    expect(sent.some((s) => s.url.startsWith("https://gmail.googleapis.com"))).toBe(false);
  });

  it("writes a header that is not ASCII as an encoded word", () => {
    const raw = rawMail({ to: ["a@b.co"], cc: ["c@d.co"], subject: "玫瑰", text: "好", inReplyTo: null });
    const decoded = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    expect(decoded.split("\r\n").slice(0, 3)).toEqual(["To: a@b.co", "Cc: c@d.co", `Subject: =?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode("玫瑰")))}?=`]);
  });
});

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const json64 = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));

async function pushToken(claims: Record<string, unknown> = {}, kid = "k1"): Promise<string> {
  const head = json64({ alg: "RS256", kid, typ: "JWT" });
  const body = json64({ iss: "https://accounts.google.com", aud: PUSH.GOOGLE_PUSH_AUDIENCE, email: PUSH.GOOGLE_PUSH_ACCOUNT, email_verified: true, exp: Math.floor(clock / 1000) + 3600, ...claims });
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pushKeys.privateKey, new TextEncoder().encode(`${head}.${body}`)));
  return `Bearer ${head}.${body}.${b64url(signature)}`;
}

const pushBody = (mailbox: string, historyId: string | number) => JSON.stringify({ message: { data: btoa(JSON.stringify({ emailAddress: mailbox, historyId })), messageId: "1" }, subscription: "projects/bucky/subscriptions/gmail" });

function heard(): ConnectorEvent[][] {
  const told: ConnectorEvent[][] = [];
  Object.assign(env, { NOTICES: { trigger: async (_: string, events: ConnectorEvent[]) => (told.push(events), events.map((e) => ({ event: e.id, runs: 1, privateNote: null }))) } });
  return told;
}

async function given(products: string[]): Promise<void> {
  await connected();
  const session = await ledger(env).createClientSession("phone");
  expect(await rpc.googleAttach(session, "garden", "1077", products as never)).toMatchObject({ products });
  sent = [];
}

describe("Google's push", () => {
  it("is taken only with Google's token for our push subscription", async () => {
    Object.assign(env, PUSH);
    expect(await verifyPush(env, await pushToken(), clock)).toBe(true);
    expect(await verifyPush(env, await pushToken({ aud: "https://elsewhere.example.com" }), clock)).toBe(false);
    expect(await verifyPush(env, await pushToken({ email: "someone@else.iam.gserviceaccount.com" }), clock)).toBe(false);
    expect(await verifyPush(env, await pushToken({ email_verified: false }), clock)).toBe(false);
    expect(await verifyPush(env, await pushToken({ exp: Math.floor(clock / 1000) - 1 }), clock)).toBe(false);
    expect(await verifyPush(env, await pushToken({}, "k9"), clock)).toBe(false);
    const good = await pushToken();
    expect(await verifyPush(env, `${good.slice(0, -4)}AAAA`, clock)).toBe(false);
    expect(await verifyPush(env, null, clock)).toBe(false);
    Object.assign(env, { GOOGLE_PUSH_AUDIENCE: undefined });
    expect(await verifyPush(env, good, clock)).toBe(false);
  });

  it("reads the mailbox and history id Gmail published", () => {
    expect(pushedMail(pushBody("Ana@Example.com", 130))).toEqual({ mailbox: "ana@example.com", historyId: "130" });
    expect(pushedMail(pushBody("ana@example.com", "13a"))).toBeNull();
    expect(pushedMail("{}")).toBeNull();
  });
});

describe("Gmail events", () => {
  it("watch the inbox while a bot is given Gmail, give each new message to that bot, and stop when none is", async () => {
    Object.assign(env, PUSH);
    const told = heard();
    await given(["gmail"]);
    await runDurableObjectAlarm(vault(env, FOUNDER));
    expect(sent.filter((s) => s.url.endsWith("/watch")).map((s) => JSON.parse(s.body))).toEqual([{ topicName: "projects/bucky/topics/gmail", labelIds: ["INBOX"], labelFilterBehavior: "INCLUDE" }]);

    const refused = createExecutionContext();
    expect((await googlePushed(env, new Request(`${ORIGIN}/hooks/google`, { method: "POST", body: pushBody("ana@example.com", 130) }), refused)).status).toBe(401);
    historyAnswer = {
      historyId: "130",
      history: [{ messagesAdded: [{ message: { id: "m7", threadId: "t7", labelIds: ["INBOX", "UNREAD"] } }] }, { messagesAdded: [{ message: { id: "m8", threadId: "t7", labelIds: ["SENT"] } }] }],
    };
    const ctx = createExecutionContext();
    const pushed = await googlePushed(env, new Request(`${ORIGIN}/hooks/google`, { method: "POST", headers: { authorization: await pushToken() }, body: pushBody("ana@example.com", 130) }), ctx);
    await waitOnExecutionContext(ctx);
    expect(pushed.status).toBe(204);
    expect(new URL(sent.find((s) => s.url.includes("/history?"))!.url).searchParams.get("startHistoryId")).toBe("100");
    expect(told).toEqual([
      [
        {
          id: "gmail:1077:m7",
          kind: "google.mail",
          bot: "garden",
          connection: "google",
          actor: { id: "bea@example.com", name: "Bea Roe", isOwner: false },
          place: "ana@example.com",
          source: "Gmail from Bea Roe: Roses",
          text: "Can you prune them? It's late",
          fields: { from: "bea@example.com", from_name: "Bea Roe", to: "ana@example.com", subject: "Roses", id: "m7", thread_id: "t7", message_id: "<r7@mail>", verified: "yes", labels: "INBOX,UNREAD" },
          reply: null,
          at: clock,
        },
      ],
    ]);

    historyAnswer = { historyId: "131" };
    sent = [];
    expect(await googleDelivered(env, "ana@example.com", "131", clock)).toEqual({ bots: 0 });
    expect(new URL(sent.find((s) => s.url.includes("/history?"))!.url).searchParams.get("startHistoryId")).toBe("130");
    expect(await googleDelivered(env, "nobody@example.com", "131", clock)).toEqual({ bots: 0 });

    const session = await ledger(env).createClientSession("phone");
    await rpc.googleAttach(session, "garden", "1077", ["drive"]);
    sent = [];
    await runDurableObjectAlarm(vault(env, FOUNDER));
    expect(sent.map((s) => [s.method, s.url]).filter(([, u]) => u!.includes("gmail"))).toEqual([["POST", "https://gmail.googleapis.com/gmail/v1/users/me/stop"]]);
    expect(await runInDurableObject(vault(env, FOUNDER), (_, state) => state.storage.getAlarm())).toBeNull();
  });

  it("start over from the pushed history id when Google no longer has the stored one", async () => {
    Object.assign(env, PUSH);
    const told = heard();
    await given(["gmail"]);
    await runDurableObjectAlarm(vault(env, FOUNDER));
    vi.mocked(globalThis.fetch).mockImplementationOnce(async () => Response.json({ error: { code: 404 } }, { status: 404 }));
    expect(await googleDelivered(env, "ana@example.com", "500", clock)).toEqual({ bots: 0 });
    historyAnswer = { historyId: "501" };
    sent = [];
    await googleDelivered(env, "ana@example.com", "501", clock);
    expect(new URL(sent.find((s) => s.url.includes("/history?"))!.url).searchParams.get("startHistoryId")).toBe("500");
    expect(told).toEqual([]);
  });

  it("give a rule the mail's own words: its plain text, else its HTML without tags, else the snippet", () => {
    const part = (mimeType: string, words: string) => ({ mimeType, body: { data: b64url(new TextEncoder().encode(words)) } });
    const both = { ...NEW_MAIL, payload: { mimeType: "multipart/alternative", parts: [part("text/plain", "Hi Ana,\r\n\r\n\r\n\r\nThe roses.\r\n"), part("text/html", "<p>Hi</p>")] } };
    expect(mailText(both)).toBe("Hi Ana,\n\nThe roses.");
    const html = { ...NEW_MAIL, payload: { mimeType: "multipart/mixed", parts: [{ mimeType: "multipart/alternative", parts: [part("text/html", "<style>p{}</style><p>Hi &amp; bye</p><p>Bea</p>")] }] } };
    expect(mailText(html)).toBe("Hi & bye\nBea");
    expect(mailText({ ...NEW_MAIL, payload: { mimeType: "text/plain", body: { data: b64url(new TextEncoder().encode("x".repeat(4100))) } } })).toBe(`${"x".repeat(4000)}…`);
    expect(mailText(NEW_MAIL)).toBe("Can you prune them? It's late");
  });

  it("name the sender as the actor, whether or not the From header has a name", () => {
    const bare = { ...NEW_MAIL, payload: { headers: [{ name: "From", value: "bea@example.com" }] } };
    expect(mailHappening(bare, "ana@example.com").actor).toEqual({ id: "bea@example.com", name: "bea@example.com", isOwner: false });
    const quoted = { ...NEW_MAIL, payload: { headers: [{ name: "From", value: '"Roe, Bea" <bea@example.com>' }] } };
    expect(mailHappening(quoted, "ana@example.com").actor.name).toBe("Roe, Bea");
  });

  it("know the owner only when their own domain vouches for the mail", () => {
    const own = (...found: string[]) => mailHappening({ ...NEW_MAIL, payload: { headers: [...found.map((value) => ({ name: "Authentication-Results", value })), { name: "From", value: "Ana <ana@example.com>" }] } }, "ana@example.com");
    expect(own("mx.google.com; dmarc=pass header.from=example.com")).toMatchObject({ actor: { isOwner: true }, fields: { verified: "yes" } });
    expect(own()).toMatchObject({ actor: { isOwner: false }, fields: { verified: "no" } });
    expect(own("mx.google.com; spf=fail; dmarc=fail", "mx.google.com; dmarc=pass").actor.isOwner).toBe(false);
  });
});

describe("How a bot's Google stands", () => {
  const WEEK = 7 * 86_400_000;
  type Told = { bot: string; id: string; health: ConnectionHealth };
  const added = (historyId: string, ...ids: string[]) => ({ historyId, history: ids.map((id) => ({ messagesAdded: [{ message: { id, threadId: "t7", labelIds: ["INBOX"] } }] })) });
  const alarm = () => runDurableObjectAlarm(vault(env, FOUNDER));
  const dueAt = () => runInDurableObject(vault(env, FOUNDER), (_, state) => state.storage.getAlarm());
  const since = () => sent.filter((s) => s.url.includes("/history?")).map((s) => new URL(s.url).searchParams.get("startHistoryId"));

  /** What the Desk hears; it takes what `takes` lets it. */
  function desk(takes: { stands: boolean; events: boolean } = { stands: true, events: true }) {
    const stands: Told[] = [];
    const events: string[] = [];
    Object.assign(env, {
      NOTICES: {
        connectionStands: async (_: string, bot: string, id: string, health: ConnectionHealth) => takes.stands && !!stands.push({ bot, id, health }),
        trigger: async (_: string, all: ConnectorEvent[]) => {
          if (!takes.events) throw new Error("down");
          events.push(...all.map((e) => e.id));
          return all.map((e) => ({ event: e.id, runs: 1, privateNote: null }));
        },
      },
    });
    return { stands, events, takes };
  }
  const standing = (health: Partial<ConnectionHealth> = {}) => ({ bot: "garden", id: "google", health: { ended: false, missing: {}, ...health } });

  it("is told once, with the events that cannot come and why", async () => {
    const { stands } = desk();
    await given(["drive"]);
    await alarm();
    expect(stands).toEqual([standing({ missing: { "google.mail": expect.stringContaining("does not include Gmail"), "google.event_soon": expect.stringContaining("does not include Google Calendar") } })]);
    const session = await ledger(env).createClientSession("phone");
    await rpc.googleAttach(session, "garden", "1077", ["gmail", "calendar"]);
    await alarm();
    await alarm();
    expect(stands.slice(1)).toEqual([standing({ missing: { "google.mail": "Gmail does not tell this Bucky about new mail." } })]);
  });

  it("changes by itself once this Bucky is set up for Gmail's notifications", async () => {
    const { stands } = desk();
    await given(["gmail", "calendar"]);
    await alarm();
    Object.assign(env, PUSH);
    await rpc.call("gmail-search", {}, await asBot("garden"), "tools", null);
    await alarm();
    expect(sent.some((s) => s.url.endsWith("/watch"))).toBe(true);
    expect(stands.at(-1)).toEqual(standing());
  });

  it("says that mail cannot come when Gmail refuses the watch, and tries again", async () => {
    Object.assign(env, PUSH);
    const { stands } = desk();
    watchAnswer = () => Response.json({}, { status: 403 });
    await given(["gmail", "calendar"]);
    await alarm();
    expect(stands).toEqual([standing({ missing: { "google.mail": expect.any(String) } })]);
    watchAnswer = () => Response.json({ historyId: "100", expiration: String(clock + WEEK) });
    clock += 3_600_000;
    await alarm();
    expect(stands.at(-1)).toEqual(standing());
  });

  it.each([401, 429, 503])("takes no answer %i of Gmail's for a refusal", async (status) => {
    Object.assign(env, PUSH);
    const { stands } = desk();
    watchAnswer = () => Response.json({}, { status });
    await given(["gmail", "calendar"]);
    await alarm();
    watchAnswer = () => Response.json({ historyId: "100", expiration: String(clock + WEEK) });
    clock += 3_600_000;
    await alarm();
    expect(sent.filter((s) => s.url.endsWith("/watch"))).toHaveLength(2);
    expect(stands).toEqual([standing()]);
  });

  it("is told again when the Desk did not take it", async () => {
    const { stands, takes } = desk({ stands: false, events: true });
    await given(["gmail", "calendar"]);
    await alarm();
    expect(stands).toEqual([]);
    takes.stands = true;
    await alarm();
    expect(stands).toHaveLength(1);
  });

  it("ends when Google says it does, stops looking, and once given again catches up on the mail in between", async () => {
    Object.assign(env, PUSH);
    const { stands, events } = desk();
    firstAnswer = { refresh_token_expires_in: 600 };
    await given(["gmail", "calendar"]);
    await alarm();
    expect(stands).toEqual([standing()]);
    clock += 600_000;
    refreshAnswer = { error: "invalid_grant" };
    await alarm();
    expect(stands.at(-1)).toEqual(standing({ ended: true }));
    expect(await dueAt()).toBeNull();
    sent = [];
    expect(await googleDelivered(env, "ana@example.com", "120", clock)).toEqual({ bots: 0 });
    expect(stands).toHaveLength(2);

    clock += WEEK / 2;
    refreshAnswer = { access_token: "ya29.minted", expires_in: 3600 };
    historyAnswer = added("150", "m7", "m9");
    firstAnswer = { refresh_token_expires_in: WEEK / 1000 };
    await connected();
    await alarm();
    expect(since()).toEqual(["100"]);
    expect(events).toEqual(["gmail:1077:m7", "gmail:1077:m9"]);
    expect(stands.at(-1)).toEqual(standing());
    sent = [];
    await googleDelivered(env, "ana@example.com", "151", clock);
    expect(since()).toEqual(["150"]);
  });

  it("goes on past the end that Google gave when Google still accepts it", async () => {
    const { stands } = desk();
    firstAnswer = { refresh_token_expires_in: 600 };
    await given(["drive"]);
    await alarm();
    expect(await dueAt()).toBe(clock + 600_000);
    clock += 600_000;
    await alarm();
    expect(stands).toHaveLength(1);
    expect(await dueAt()).toBeNull();
  });

  it("keeps mail that could not be read or handed over for the next push", async () => {
    Object.assign(env, PUSH);
    const { events, takes } = desk();
    await given(["gmail"]);
    await alarm();
    historyAnswer = added("130", ...Array.from({ length: 12 }, (_, i) => `m${i}`));
    mailAnswer = (id) => (id === "m11" ? Response.json({}, { status: 429 }) : id === "m3" ? Response.json({}, { status: 404 }) : Response.json({ ...NEW_MAIL, id }));
    expect(await googleDelivered(env, "ana@example.com", "130", clock)).toEqual({ bots: 10 });
    mailAnswer = (id) => Response.json({ ...NEW_MAIL, id });
    takes.events = false;
    await googleDelivered(env, "ana@example.com", "131", clock);
    takes.events = true;
    sent = [];
    await googleDelivered(env, "ana@example.com", "132", clock);
    expect(since()).toEqual(["100"]);
    expect(events).toContain("gmail:1077:m11");
    sent = [];
    await googleDelivered(env, "ana@example.com", "133", clock);
    expect(since()).toEqual(["132"]);
  });

  it("finds mail whose push got lost when the watch is renewed", async () => {
    Object.assign(env, PUSH);
    const { events } = desk();
    await given(["gmail"]);
    await alarm();
    clock += 86_400_000 + 60_000;
    historyAnswer = added("140", "m8");
    watchAnswer = () => Response.json({ historyId: "140", expiration: String(clock + WEEK) });
    await alarm();
    expect(events).toEqual(["gmail:1077:m8"]);
  });
});

describe("Calendar events", () => {
  it("announce an event once, up to 15 minutes before it starts, to the bots given Calendar", async () => {
    const told = heard();
    const at = (minutes: number) => new Date(clock + minutes * 60_000).toISOString();
    calendarItems = [
      { id: "e1", summary: "Garden club", start: { dateTime: at(10) }, end: { dateTime: at(70) }, location: "Hall", htmlLink: "https://calendar.google.com/e1", attendees: [{ email: "bea@example.com" }] },
      { id: "e2", summary: "Later", start: { dateTime: at(40) } },
      { id: "e3", summary: "All day", start: { date: "2093-12-08" } },
      { id: "e4", summary: "Off", status: "cancelled", start: { dateTime: at(5) } },
      { id: "e5", summary: "Going on", start: { dateTime: at(-5) } },
    ];
    await given(["calendar"]);
    await runDurableObjectAlarm(vault(env, FOUNDER));
    expect(sent.some((s) => s.url.includes("/watch"))).toBe(false);
    expect(told).toEqual([
      [
        {
          id: `calendar:1077:e1@${at(10)}`,
          kind: "google.event_soon",
          bot: "garden",
          connection: "google",
          actor: { id: "ana@example.com", name: "ana@example.com", isOwner: true },
          place: "ana@example.com",
          source: "Google Calendar: Garden club",
          text: "",
          fields: { title: "Garden club", start: at(10), end: at(70), location: "Hall", link: "https://calendar.google.com/e1", minutes: "10", event_id: "e1", attendees: "bea@example.com" },
          reply: null,
          at: clock,
        },
      ],
    ]);
    expect(await runInDurableObject(vault(env, FOUNDER), (_, state) => state.storage.getAlarm())).toBe(clock + 5 * 60_000);

    clock += 5 * 60_000;
    await runDurableObjectAlarm(vault(env, FOUNDER));
    expect(told).toHaveLength(1);
  });

  it("treat a moved event as a new announcement, and one past 15 minutes as none yet", () => {
    const now = Date.UTC(2093, 0, 1);
    const first = soonHappening({ id: "e1", start: { dateTime: new Date(now + 600_000).toISOString() } }, "ana@example.com", now);
    const moved = soonHappening({ id: "e1", start: { dateTime: new Date(now + 840_000).toISOString() } }, "ana@example.com", now);
    expect(first!.key).not.toBe(moved!.key);
    expect(soonHappening({ id: "e1", start: { dateTime: new Date(now + 16 * 60_000).toISOString() } }, "ana@example.com", now)).toBeNull();
  });
});
