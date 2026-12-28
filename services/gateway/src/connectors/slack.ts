// Slack: every bot is its own Slack app (its own @name), made with `apps.manifest.create` from the App Configuration
// Token the owner pastes once per workspace (the link). The manifest points the app's events at this connection's own
// hook URL, so an event needs no lookup to find its bot, and is verified with that app's signing secret.
//
//   link secrets        config token and its refresh token (Slack expires the token after 12 h; rotated on use)
//   connection secrets  bot token, signing secret, client secret; the installer's user id is the owner
//   events              app_mention -> slack.mention; message.channels -> slack.message (other bots' posts dropped)
import type { ConnectorEvent, EventFields, ReplyTarget } from "../connector";
import type { AccountId, BotId } from "../identity";

export const SLACK_API = "https://slack.com/api";
export const SKEW_S = 5 * 60;
export const BOT_SCOPES = ["app_mentions:read", "channels:history", "channels:read", "chat:write", "users:read"];

export type SlackCall = (method: string, token: string | null, params: Record<string, string>) => Promise<Record<string, unknown>>;

/** One Slack Web API call, form-encoded, answered as JSON; Slack's own `ok: false` comes back as it is. */
export function slackCall(fetcher: typeof fetch = fetch, api = SLACK_API): SlackCall {
  return async (method, token, params) => {
    const res = await fetcher(`${api}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ok: false, error: `http_${res.status}` };
    return (await res.json()) as Record<string, unknown>;
  };
}

export interface ConfigTokens {
  token: string;
  refresh: string;
  /** When Slack expires `token`, in ms. */
  expires: number;
  team: string;
}

/** A fresh configuration token from its refresh token. Slack makes the old pair unusable, so the caller keeps this one. */
export async function rotate(call: SlackCall, refresh: string, now: number): Promise<ConfigTokens | { error: string }> {
  const r = await call("tooling.tokens.rotate", null, { refresh_token: refresh });
  if (r.ok !== true || typeof r.token !== "string" || typeof r.refresh_token !== "string") return { error: explain(r.error) };
  return { token: r.token, refresh: r.refresh_token, expires: typeof r.exp === "number" ? r.exp * 1000 : now + 12 * 3600_000, team: String(r.team_id ?? "") };
}

export function manifest(name: string, hookUrl: string, redirectUrl: string): Record<string, unknown> {
  const display = name.slice(0, 35);
  return {
    display_information: { name: display, description: `${display}, a Bucky bot.` },
    features: { bot_user: { display_name: display.slice(0, 80), always_online: true } },
    oauth_config: { redirect_urls: [redirectUrl], scopes: { bot: BOT_SCOPES } },
    settings: {
      event_subscriptions: { request_url: hookUrl, bot_events: ["app_mention", "message.channels"] },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
}

export interface MadeApp {
  appId: string;
  clientId: string;
  clientSecret: string;
  signingSecret: string;
  authorizeUrl: string;
}

export async function createApp(call: SlackCall, configToken: string, app: Record<string, unknown>): Promise<MadeApp | { error: string }> {
  const r = await call("apps.manifest.create", configToken, { manifest: JSON.stringify(app) });
  const c = r.credentials as Record<string, unknown> | undefined;
  if (r.ok !== true || !c || typeof r.app_id !== "string") return { error: explain(r.error, r.errors) };
  return { appId: r.app_id, clientId: String(c.client_id), clientSecret: String(c.client_secret), signingSecret: String(c.signing_secret), authorizeUrl: String(r.oauth_authorize_url) };
}

export interface Installed {
  botToken: string;
  botUser: string;
  installer: string;
  team: string;
}

export async function install(call: SlackCall, app: Pick<MadeApp, "clientId" | "clientSecret">, code: string, redirectUrl: string): Promise<Installed | { error: string }> {
  const r = await call("oauth.v2.access", null, { client_id: app.clientId, client_secret: app.clientSecret, code, redirect_uri: redirectUrl });
  const user = r.authed_user as { id?: string } | undefined;
  const team = r.team as { name?: string } | undefined;
  if (r.ok !== true || typeof r.access_token !== "string" || !user?.id) return { error: explain(r.error) };
  return { botToken: r.access_token, botUser: String(r.bot_user_id ?? ""), installer: user.id, team: team?.name ?? "" };
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Slack's v0 request signature, within five minutes of now. */
export async function verified(signingSecret: string, timestamp: string | null, signature: string | null, body: string, now: number): Promise<boolean> {
  if (!timestamp || !signature || !/^\d+$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > SKEW_S) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(signingSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = `v0=${hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${timestamp}:${body}`)))}`;
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

/** Where a run's reply goes in Slack: the event's channel and thread. */
export interface SlackPlace {
  channel: string;
  thread: string;
}

export const placeOf = (target: ReplyTarget): SlackPlace => JSON.parse(target.ref) as SlackPlace;

/** What a Slack event is, before names are looked up: null for anything that is not a person's post or mention. */
export interface SlackEvent {
  id: string;
  kind: "slack.mention" | "slack.message";
  user: string;
  channel: string;
  text: string;
  ts: string;
  thread: string | null;
}

export function slackEvent(payload: Record<string, unknown>, botUser: string): SlackEvent | null {
  const e = payload.event as Record<string, unknown> | undefined;
  if (payload.type !== "event_callback" || typeof payload.event_id !== "string" || !e) return null;
  if (typeof e.user !== "string" || typeof e.channel !== "string" || typeof e.ts !== "string" || e.bot_id || e.subtype || e.user === botUser) return null;
  const kind = e.type === "app_mention" ? "slack.mention" : e.type === "message" && e.channel_type === "channel" ? "slack.message" : null;
  if (!kind) return null;
  const text = String(e.text ?? "").replaceAll(`<@${botUser}>`, "").trim();
  return { id: payload.event_id, kind, user: e.user, channel: e.channel, text, ts: e.ts, thread: typeof e.thread_ts === "string" && e.thread_ts !== e.ts ? e.thread_ts : null };
}

export function connectorEvent(
  e: SlackEvent,
  who: { account: AccountId; bot: BotId; connection: string; installer: string },
  names: { user: string; channel: string },
  now: number,
): ConnectorEvent {
  return {
    id: e.id,
    kind: e.kind,
    bot: who.bot,
    connection: who.connection,
    actor: { id: e.user, name: names.user, isOwner: e.user === who.installer },
    place: e.channel,
    source: `Slack #${names.channel}`,
    text: e.text,
    fields: { user_id: e.user, thread: e.thread ? "yes" : "no", ts: e.ts, thread_ts: e.thread ?? "", channel_name: names.channel } satisfies EventFields<"slack.message">,
    reply: { connection: who.connection, ref: JSON.stringify({ channel: e.channel, thread: e.thread ?? e.ts } satisfies SlackPlace) },
    at: now,
  };
}

const EXPLAINED: Record<string, string> = {
  invalid_refresh_token: "Slack did not accept that refresh token. Make a new configuration token and paste both again.",
  token_expired: "The Slack configuration token expired. Paste a new one.",
  invalid_auth: "Slack did not accept the token.",
  not_authed: "Slack did not accept the token.",
  invalid_code: "Slack did not accept the install. Try connecting again.",
  bad_redirect_uri: "Slack refused the install's return address.",
};

function explain(error: unknown, details?: unknown): string {
  const code = typeof error === "string" ? error : "unknown_error";
  const first = Array.isArray(details) && details[0] && typeof details[0] === "object" ? (details[0] as { message?: string }).message : undefined;
  return EXPLAINED[code] ?? `Slack answered ${code}${first ? `: ${first}` : ""}.`;
}
