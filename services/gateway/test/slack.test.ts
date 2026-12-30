import { applyD1Migrations, env, reset } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorEvent } from "../src/connector";
import { FOUNDER } from "../src/identity";
import { ledger } from "../src/ledger";

const ORIGIN = "https://gw.example.com";
const realFetch = globalThis.fetch;
const rpc = exports.GatewayRpc;
const SIGNING = "signing-secret-1";

type Call = { method: string; auth: string | null; params: Record<string, string> };
let calls: Call[] = [];
let told: unknown[][] = [];
let triggered: ConnectorEvent[][] = [];
let note: string | null = null;
let clock = Date.UTC(2093, 11, 7, 1, 0, 0);

const SLACK: Record<string, (p: Record<string, string>) => Record<string, unknown>> = {
  "tooling.tokens.rotate": (p) => (p.refresh_token?.startsWith("xoxe-1-") ? { ok: true, token: `xoxe.xoxp-1-${p.refresh_token.slice(7)}`, refresh_token: `${p.refresh_token}r`, team_id: p.refresh_token === "xoxe-1-other" ? "T2" : "T1", exp: clock / 1000 + 43200 } : { ok: false, error: "invalid_refresh_token" }),
  "apps.manifest.create": () => ({ ok: true, app_id: "A1", credentials: { client_id: "C1", client_secret: "client-secret", signing_secret: SIGNING }, oauth_authorize_url: "https://slack.com/oauth/v2/authorize?client_id=C1&scope=chat%3Awrite" }),
  "oauth.v2.access": (p) => (p.code === "good" ? { ok: true, access_token: "xoxb-bot", bot_user_id: "UBOT", authed_user: { id: "UOWNER" }, team: { name: "Garden Co" } } : { ok: false, error: "invalid_code" }),
  "users.info": (p) => ({ ok: true, user: { real_name: p.user === "UOWNER" ? "Justin" : "Ana", profile: { display_name: "" } } }),
  "conversations.info": () => ({ ok: true, channel: { name: "bugs" } }),
  "chat.postEphemeral": () => ({ ok: true }),
  "chat.postMessage": () => ({ ok: true, ts: "1700000000.0001" }),
  "chat.update": () => ({ ok: true }),
  "apps.manifest.delete": () => ({ ok: true }),
};

function gateway(path: string, init: RequestInit = {}) {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
}

async function signed(body: string, at = clock, secret = SIGNING): Promise<Record<string, string>> {
  const ts = String(Math.floor(at / 1000));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${ts}:${body}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${mac}`, "content-type": "application/json" };
}

const mention = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "event_callback", event_id: "Ev1", team_id: "T1", event: { type: "app_mention", user: "UOWNER", channel: "C9", text: "<@UBOT> water the tomatoes?", ts: "1700000000.0002", ...extra } });

/** Link the workspace, make Garden's app, and install it as the owner: the hook path Slack was given. */
async function connected(): Promise<string> {
  const session = await ledger(env).createClientSession("phone");
  await rpc.slackLink(session, "xoxe-1-AAA");
  const { url } = (await rpc.slackAttach(session, "garden", "Garden", "T1")) as { url: string };
  const state = new URL(url).searchParams.get("state")!;
  expect((await gateway(`/hooks/slack/installed?code=good&state=${state}`)).status).toBe(302);
  const manifest = JSON.parse(calls.find((c) => c.method === "apps.manifest.create")!.params.manifest!);
  return new URL(manifest.settings.event_subscriptions.request_url).pathname;
}

beforeEach(async () => {
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  calls = [];
  told = [];
  triggered = [];
  note = null;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  (env as { NOTICES?: unknown }).NOTICES = {
    notice: async () => {},
    connectionChanged: async (...args: unknown[]) => void told.push(args),
    trigger: async (_account: string, events: ConnectorEvent[]) => {
      triggered.push(events);
      return events.map((e) => ({ event: e.id, runs: note ? 0 : 1, privateNote: note }));
    },
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const method = /^https:\/\/slack\.com\/api\/(.+)$/.exec(request.url)?.[1];
    if (!method) return realFetch(input, init);
    const params = Object.fromEntries(new URLSearchParams(await request.text()));
    calls.push({ method, auth: request.headers.get("authorization"), params });
    return Response.json(SLACK[method]?.(params) ?? { ok: false, error: "unknown_method" });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("linking a workspace and giving a bot its own Slack app", () => {
  it("uses the dev tunnel for Slack events, authorization and code exchange while Bucky runs locally", async () => {
    const tunnel = "https://dev-gateway.hirebucky.com";
    const callback = tunnel + "/hooks/slack/installed";
    const previous = env.GATEWAY_ORIGIN;
    Object.assign(env, { GATEWAY_ORIGIN: "http://127.0.0.1:8786", SLACK_CALLBACK_ORIGIN: tunnel });
    try {
      const session = await ledger(env).createClientSession("phone");
      await rpc.slackLink(session, "xoxe-1-AAA");
      const result = await rpc.slackAttach(session, "garden", "Garden", "T1");
      if ("error" in result) throw new Error(result.error);
      const app = JSON.parse(calls.find((c) => c.method === "apps.manifest.create")!.params.manifest!);
      expect(new URL(app.settings.event_subscriptions.request_url).origin).toBe(tunnel);
      expect(app.oauth_config.redirect_urls).toEqual([callback]);
      const auth = new URL(result.url);
      expect(auth.searchParams.get("redirect_uri")).toBe(callback);
      const done = await gateway(`/hooks/slack/installed?code=good&state=${auth.searchParams.get("state")}`);
      expect(done.status).toBe(302);
      expect(calls.find((c) => c.method === "oauth.v2.access")!.params.redirect_uri).toBe(callback);
    } finally {
      Object.assign(env, { GATEWAY_ORIGIN: previous, SLACK_CALLBACK_ORIGIN: undefined });
    }
  });

  it("links with the configuration token's refresh token, and refuses anything else", async () => {
    const session = await ledger(env).createClientSession("phone");
    expect(await rpc.slackLink(session, "xoxe.xoxp-1-AAA")).toEqual({ error: "Paste the Refresh Token: it starts with xoxe-, not xoxe.xoxp-." });
    expect(await rpc.slackLink(session, "xoxe-2-BAD")).toEqual({ error: "Slack did not accept that refresh token. Make a new configuration token and paste both again." });
    expect(await rpc.slackLink("cs_wrong", "xoxe-1-AAA")).toEqual({ error: expect.stringContaining("Sign in again") });
    expect(await rpc.slackLink(session, "xoxe-1-AAA")).toEqual({ team: "T1", label: "Slack workspace T1", createdAt: clock });
    expect(await rpc.slackLinks(session)).toEqual([{ team: "T1", label: "Slack workspace T1", createdAt: clock }]);
  });

  it("makes the bot's app pointed at its own hook, installs it as the owner, and tells the Desk", async () => {
    const session = await ledger(env).createClientSession("phone");
    expect(await rpc.slackAttach(session, "garden", "Garden", "T1")).toEqual({ error: "Link this Slack workspace first." });
    await rpc.slackLink(session, "xoxe-1-AAA");
    const { url } = (await rpc.slackAttach(session, "garden", "Garden", "T1")) as { url: string };
    const create = calls.find((c) => c.method === "apps.manifest.create")!;
    expect(create.auth).toBe("Bearer xoxe.xoxp-1-AAA");
    const manifest = JSON.parse(create.params.manifest!);
    expect(manifest.display_information.name).toBe("Garden");
    expect(manifest.oauth_config).toEqual({ redirect_urls: ["https://gw.example.com/hooks/slack/installed"], scopes: { bot: ["app_mentions:read", "channels:history", "channels:read", "chat:write", "users:read"] } });
    expect(manifest.settings.event_subscriptions.request_url).toMatch(/^https:\/\/gw\.example\.com\/hooks\/slack\/owner\/[A-Za-z0-9_-]{24}$/);
    expect(manifest.settings.event_subscriptions.bot_events).toEqual(["app_mention", "message.channels"]);
    const back = new URL(url);
    expect([back.origin + back.pathname, back.searchParams.get("client_id"), back.searchParams.get("redirect_uri")]).toEqual(["https://slack.com/oauth/v2/authorize", "C1", "https://gw.example.com/hooks/slack/installed"]);
    expect(back.searchParams.get("state")).toMatch(/^owner\.[A-Za-z0-9_-]{24}$/);

    const refused = await gateway(`/hooks/slack/installed?code=bad&state=${back.searchParams.get("state")}`);
    expect(await refused.text()).toContain("Slack did not accept the install. Try connecting again.");
    const done = await gateway(`/hooks/slack/installed?code=good&state=${back.searchParams.get("state")}`);
    expect([done.status, done.headers.get("location")]).toEqual([302, "https://app.example.com/bots/garden/info?section=connections"]);
    expect(told).toEqual([[FOUNDER, "garden", { id: "slack", provider: "slack", label: "Garden Co" }, "slack"]]);
    expect(await rpc.slackLinks(session)).toEqual([{ team: "T1", label: "Garden Co", createdAt: clock }]);
    const again = await gateway(`/hooks/slack/installed?code=good&state=${back.searchParams.get("state")}`);
    expect(await again.text()).toContain("This Slack install was already finished or replaced.");
    expect(await rpc.slackAttach(session, "garden", "Garden", "T1")).toEqual({ error: "This bot already has Slack. Remove it first." });
  });

  it("leads an owner who set out from Bucky's own app back into it", async () => {
    const session = await ledger(env).createClientSession("phone");
    await rpc.slackLink(session, "xoxe-1-AAA");
    const { url } = (await rpc.slackAttach(session, "garden", "Garden", "T1", true)) as { url: string };
    const done = await gateway(`/hooks/slack/installed?code=good&state=${new URL(url).searchParams.get("state")}`);
    expect([done.status, done.headers.get("location")]).toEqual([302, "bucky://connected?bot=garden"]);
    expect(told).toHaveLength(1);
  });

  it("replaces only the connected workspace's token without reinstalling its app", async () => {
    await connected();
    const session = await ledger(env).createClientSession("phone");
    expect(await rpc.slackLink(session, "xoxe-1-NEW", "other")).toHaveProperty("error");
    expect(await rpc.slackLink(session, "xoxe-1-other", "garden")).toHaveProperty("error");
    expect(await rpc.slackLinks(session)).toEqual([{ team: "T1", label: "Garden Co", createdAt: clock }]);
    expect(await rpc.slackLink(session, "xoxe-1-NEW", "garden")).toMatchObject({ team: "T1" });
    expect(calls.filter((c) => c.method === "apps.manifest.create")).toHaveLength(1);
    expect(calls.filter((c) => c.method === "apps.manifest.delete")).toHaveLength(0);
    await rpc.slackDetach(session, "garden");
    expect(calls.find((c) => c.method === "apps.manifest.delete")?.auth).toBe("Bearer xoxe.xoxp-1-NEW");
  });

  it("rotates an expiring configuration token before it makes an app", async () => {
    const session = await ledger(env).createClientSession("phone");
    await rpc.slackLink(session, "xoxe-1-AAA");
    clock += 12 * 3600_000;
    await rpc.slackAttach(session, "garden", "Garden", "T1");
    expect(calls.map((c) => [c.method, c.params.refresh_token ?? c.auth])).toEqual([
      ["tooling.tokens.rotate", "xoxe-1-AAA"],
      ["tooling.tokens.rotate", "xoxe-1-AAAr"],
      ["apps.manifest.create", "Bearer xoxe.xoxp-1-AAAr"],
    ]);
  });
});

describe("events at a bot's hook", () => {
  it("answers Slack's URL check, and refuses anything not signed by the bot's app", async () => {
    const path = await connected();
    const check = await gateway(path, { method: "POST", body: JSON.stringify({ type: "url_verification", challenge: "ch-1" }) });
    expect([check.status, await check.text()]).toEqual([200, "ch-1"]);
    const body = mention();
    expect((await gateway(path, { method: "POST", body })).status).toBe(401);
    expect((await gateway(path, { method: "POST", body, headers: await signed(body, clock, "other-secret") })).status).toBe(401);
    expect((await gateway(path, { method: "POST", body, headers: await signed(body, clock - 6 * 60_000) })).status).toBe(401);
    expect((await gateway("/hooks/slack/owner/nosuchhookatallxxxxxx", { method: "POST", body, headers: await signed(body) })).status).toBe(401);
    expect(triggered).toEqual([]);
  });

  it("hands a verified mention to the Desk as the owner's, with names and where to reply", async () => {
    const path = await connected();
    const body = mention();
    expect((await gateway(path, { method: "POST", body, headers: await signed(body) })).status).toBe(200);
    await vi.waitFor(() => expect(triggered).toHaveLength(1));
    expect(triggered[0]).toEqual([
      {
        id: "Ev1",
        kind: "slack.mention",
        bot: "garden",
        connection: "slack",
        actor: { id: "UOWNER", name: "Justin", isOwner: true },
        place: "C9",
        source: "Slack #bugs",
        text: "water the tomatoes?",
        fields: { user_id: "UOWNER", thread: "no", ts: "1700000000.0002", thread_ts: "", channel_name: "bugs" },
        reply: { connection: "slack", ref: JSON.stringify({ channel: "C9", thread: "1700000000.0002" }) },
        at: clock,
      },
    ]);
    expect(calls.filter((c) => c.method === "users.info").map((c) => c.auth)).toEqual(["Bearer xoxb-bot"]);
  });

  it("drops bots' own posts, and tells a stranger privately that the bot answers its owner", async () => {
    const path = await connected();
    const own = JSON.stringify({ type: "event_callback", event_id: "Ev2", event: { type: "message", channel_type: "channel", user: "UBOT", bot_id: "B1", channel: "C9", text: "hi", ts: "1.2" } });
    expect((await gateway(path, { method: "POST", body: own, headers: await signed(own) })).status).toBe(200);
    note = "This bot answers only its owner and the people they allow. Ask its owner if you need it.";
    const stranger = mention({ user: "UANA", thread_ts: "1699999999.0001" });
    await gateway(path, { method: "POST", body: stranger, headers: await signed(stranger) });
    await vi.waitFor(() => expect(calls.some((c) => c.method === "chat.postEphemeral")).toBe(true));
    expect(triggered.map((t) => t.map((e) => [e.id, e.actor.isOwner, e.fields.thread]))).toEqual([[["Ev1", false, "yes"]]]);
    expect(calls.find((c) => c.method === "chat.postEphemeral")!.params).toEqual({ channel: "C9", user: "UANA", text: note, thread_ts: "1699999999.0001" });
  });
});

describe("replies and removal", () => {
  it("posts a run's reply in the event's thread, then edits that one message", async () => {
    await connected();
    const target = { connection: "slack", ref: JSON.stringify({ channel: "C9", thread: "1700000000.0002" }) };
    expect(await rpc.reply(FOUNDER, "garden" as never, target, "On it…", null)).toEqual({ handle: "1700000000.0001" });
    expect(await rpc.reply(FOUNDER, "garden" as never, target, "Water them at dusk.", "1700000000.0001")).toEqual({ handle: "1700000000.0001" });
    expect(calls.filter((c) => c.method.startsWith("chat.")).map((c) => [c.method, c.params])).toEqual([
      ["chat.postMessage", { channel: "C9", thread_ts: "1700000000.0002", text: "On it…" }],
      ["chat.update", { channel: "C9", ts: "1700000000.0001", text: "Water them at dusk." }],
    ]);
    expect(await rpc.reply(FOUNDER, "brew" as never, target, "x", null)).toEqual({ error: "not_connected" });
  });

  it("deletes the bot's app and forgets it, after which its hook answers nothing", async () => {
    const path = await connected();
    const session = await ledger(env).createClientSession("phone");
    expect(await rpc.slackDetach(session, "garden")).toEqual({ ok: true });
    expect(calls.find((c) => c.method === "apps.manifest.delete")!.params).toEqual({ app_id: "A1" });
    expect(await rpc.slackDetach(session, "garden")).toEqual({ ok: true });
    const body = mention();
    expect((await gateway(path, { method: "POST", body, headers: await signed(body) })).status).toBe(401);
  });
});
