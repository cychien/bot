// The Google connector: an account grants Bucky Gmail, Calendar, and Drive once (OAuth, offline), and each bot is
// given the products it may use. The refresh token stays sealed in the account's Vault; an access token is minted from
// it there per call, so nothing on a machine ever holds either.
import type { ConnectorEvent, EventFields } from "../connector";
import type { Env } from "../env";
import type { AccountId } from "../identity";
import { entities, vouched } from "../mail";
import { type LinkState, readState, signState } from "./linkstate";

export type GoogleProduct = "gmail" | "calendar" | "drive";
export const GOOGLE_PRODUCTS: readonly GoogleProduct[] = ["gmail", "calendar", "drive"];
export const PRODUCT_NAMES: Record<GoogleProduct, string> = { gmail: "Gmail", calendar: "Google Calendar", drive: "Google Drive" };

const AUTH = "https://www.googleapis.com/auth";
export const PRODUCT_SCOPES: Record<GoogleProduct, readonly string[]> = {
  gmail: [`${AUTH}/gmail.readonly`, `${AUTH}/gmail.send`],
  calendar: [`${AUTH}/calendar.readonly`],
  drive: [`${AUTH}/drive.readonly`],
};
const IDENTITY_SCOPES = ["openid", "email"];

export const LINK_TTL_MS = 30 * 60_000;
export const GOOGLE_CONNECTED = "/hooks/google/connected";

/** Google's endpoints; `GOOGLE_CONNECT_API` puts every one of them under one local stand-in, path for path. */
export function googleEndpoints(env: Env) {
  const local = env.GOOGLE_CONNECT_API;
  return {
    auth: local ? `${local}/o/oauth2/v2/auth` : "https://accounts.google.com/o/oauth2/v2/auth",
    token: local ? `${local}/token` : "https://oauth2.googleapis.com/token",
    revoke: local ? `${local}/revoke` : "https://oauth2.googleapis.com/revoke",
    userinfo: local ? `${local}/userinfo` : "https://openidconnect.googleapis.com/v1/userinfo",
    gmail: local ? `${local}/gmail/v1` : "https://gmail.googleapis.com/gmail/v1",
    calendar: local ? `${local}/calendar/v3` : "https://www.googleapis.com/calendar/v3",
    drive: local ? `${local}/drive/v3` : "https://www.googleapis.com/drive/v3",
    certs: local ? `${local}/oauth2/v3/certs` : "https://www.googleapis.com/oauth2/v3/certs",
  };
}

export const signGoogleState = (env: Env, state: LinkState) => signState(env, "google-link", state);
export const readGoogleState = (env: Env, value: string, now: number) => readState(env, "google-link", value, now);

export function connectUrl(env: Env, gatewayOrigin: string, state: string, products: readonly GoogleProduct[] = GOOGLE_PRODUCTS): string | null {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return null;
  const scope = [...IDENTITY_SCOPES, ...GOOGLE_PRODUCTS.filter((p) => products.includes(p)).flatMap((p) => PRODUCT_SCOPES[p])].join(" ");
  const query = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${gatewayOrigin}${GOOGLE_CONNECTED}`,
    response_type: "code",
    scope,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `${googleEndpoints(env).auth}?${query}`;
}

/** The products whose every scope Google granted, in GOOGLE_PRODUCTS order: a person may untick some on the consent
 * screen. */
export function grantedProducts(scope: string): GoogleProduct[] {
  const granted = new Set(scope.split(/\s+/));
  return GOOGLE_PRODUCTS.filter((p) => PRODUCT_SCOPES[p].every((s) => granted.has(s)));
}

export interface GoogleGrant {
  subject: string;
  email: string;
  products: GoogleProduct[];
  refreshToken: string;
  /** When it ends by itself: a week later while Google has not published the app. Null when it lasts. */
  endsAt: number | null;
}

/** The grant a consent's `code` buys: who it is (the ID token's subject and email, from userinfo with the new access
 * token), what it covers, and the refresh token, or why not. */
export async function exchangeCode(env: Env, gatewayOrigin: string, code: string, now: number): Promise<GoogleGrant | { error: string }> {
  const at = googleEndpoints(env);
  let tokens: { access_token?: string; refresh_token?: string; refresh_token_expires_in?: number; scope?: string; error?: string };
  try {
    const response = await fetch(at.token, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID!,
        client_secret: env.GOOGLE_CLIENT_SECRET!,
        redirect_uri: `${gatewayOrigin}${GOOGLE_CONNECTED}`,
        grant_type: "authorization_code",
      }).toString(),
    });
    tokens = (await response.json().catch(() => ({}))) as typeof tokens;
  } catch {
    return { error: "Google did not answer. Connect Google again." };
  }
  if (!tokens.access_token) return { error: "Google did not accept the sign-in. Connect Google again." };
  if (!tokens.refresh_token) return { error: "Google did not give Bucky lasting access. Connect Google again and allow it." };
  const products = grantedProducts(tokens.scope ?? "");
  if (products.length === 0) return { error: "Google was connected without Gmail, Calendar, or Drive. Connect again and leave at least one ticked." };
  let me: { sub?: string; email?: string };
  try {
    me = (await (await fetch(at.userinfo, { headers: { authorization: `Bearer ${tokens.access_token}` } })).json()) as typeof me;
  } catch {
    return { error: "Google did not say which account this is. Connect Google again." };
  }
  if (!me.sub || !me.email) return { error: "Google did not say which account this is. Connect Google again." };
  const lasts = tokens.refresh_token_expires_in;
  return { subject: me.sub, email: me.email, products, refreshToken: tokens.refresh_token, endsAt: lasts ? now + lasts * 1000 : null };
}

export type Minted = { token: string; expiresAt: number } | { error: string; revoked: boolean };

/** A fresh access token for a grant. `revoked` when Google refuses the refresh token itself, so the link must be made
 * again; any other failure may pass. */
export async function mintAccess(env: Env, refreshToken: string, now: number): Promise<Minted> {
  let response: Response;
  try {
    response = await fetch(googleEndpoints(env).token, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID!, client_secret: env.GOOGLE_CLIENT_SECRET!, refresh_token: refreshToken, grant_type: "refresh_token" }).toString(),
    });
  } catch {
    return { error: "Google did not answer.", revoked: false };
  }
  const body = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (body.access_token) return { token: body.access_token, expiresAt: now + (body.expires_in ?? 3600) * 1000 };
  if (body.error === "invalid_grant") return { error: "Google no longer lets this bot in. Ask the owner to connect it again: request_connector with id and provider google.", revoked: true };
  return { error: `Google refused a new access token (${body.error ?? response.status}).`, revoked: false };
}

/** Ends at Google what Bucky keeps no more: its watch on the mailbox, then the grant itself. Whether Google took it. */
export async function giveBack(env: Env, refreshToken: string, watching: boolean): Promise<boolean> {
  const at = googleEndpoints(env);
  const post = (url: string, headers: Record<string, string>, body?: string) => fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(5000) }).catch(() => null);
  const minted = watching ? await mintAccess(env, refreshToken, Date.now()) : null;
  if (minted && "token" in minted) await post(`${at.gmail}/users/me/stop`, { authorization: `Bearer ${minted.token}` });
  const response = await post(at.revoke, { "content-type": "application/x-www-form-urlencoded" }, new URLSearchParams({ token: refreshToken }).toString());
  return response?.ok === true;
}

/** A plain-text mail as Gmail's `raw`: RFC 5322 headers, non-ASCII ones as RFC 2047 words, the body in base64. */
export function rawMail(m: { to: string[]; cc: string[]; subject: string; text: string; inReplyTo: string | null }): string {
  const word = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${base64(new TextEncoder().encode(s))}?=`);
  const headers = [
    `To: ${m.to.join(", ")}`,
    ...(m.cc.length ? [`Cc: ${m.cc.join(", ")}`] : []),
    `Subject: ${word(m.subject)}`,
    ...(m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`, `References: ${m.inReplyTo}`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  ];
  const body = base64(new TextEncoder().encode(m.text)).replace(/(.{76})/g, "$1\r\n");
  return base64(new TextEncoder().encode(`${headers.join("\r\n")}\r\n\r\n${body}`)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** How long before an event `google.event_soon` fires, and how often the Vault looks. */
export const SOON_MS = 15 * 60_000;
export const SOON_EVERY_MS = 5 * 60_000;
/** A Gmail watch lasts 7 days; it is renewed once it has fewer than 6 left, so about daily. */
export const WATCH_RENEW_LEFT_MS = 6 * 86_400_000;
/** The newest messages read when many came since the last look, and how many are asked for at the same time. */
export const MOST_MAIL = 100;
export const MAIL_AT_ONCE = 10;

type Jwk = JsonWebKey & { kid?: string };
let certs: { keys: Jwk[]; until: number } | null = null;

/** Whether this Bucky is set up to hear of new Gmail. */
export const hearsMail = (env: Env): boolean => !!(env.GOOGLE_PUSH_TOPIC && env.GOOGLE_PUSH_AUDIENCE && env.GOOGLE_PUSH_ACCOUNT);

/** Whether a Pub/Sub push carries Google's OIDC token for our push subscription: signed by Google (RS256, its published
 * keys), for `GOOGLE_PUSH_AUDIENCE`, as the service account `GOOGLE_PUSH_ACCOUNT`, and not expired. */
export async function verifyPush(env: Env, authorization: string | null, now: number): Promise<boolean> {
  if (!env.GOOGLE_PUSH_AUDIENCE || !env.GOOGLE_PUSH_ACCOUNT) return false;
  const jwt = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(authorization ?? "");
  if (!jwt) return false;
  const [, head, body, signature] = jwt;
  let header: { alg?: string; kid?: string };
  let claims: { iss?: string; aud?: string; email?: string; email_verified?: boolean; exp?: number };
  try {
    header = JSON.parse(text(fromBase64Url(head!)));
    claims = JSON.parse(text(fromBase64Url(body!)));
  } catch {
    return false;
  }
  if (header.alg !== "RS256" || !header.kid) return false;
  if (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") return false;
  if (claims.aud !== env.GOOGLE_PUSH_AUDIENCE || claims.email !== env.GOOGLE_PUSH_ACCOUNT || claims.email_verified !== true) return false;
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= now) return false;
  const jwk = (await googleCerts(env, now, header.kid)).find((k) => k.kid === header.kid);
  if (!jwk) return false;
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromBase64Url(signature!), new TextEncoder().encode(`${head}.${body}`));
}

async function googleCerts(env: Env, now: number, kid: string): Promise<Jwk[]> {
  if (certs && certs.until > now && certs.keys.some((k) => k.kid === kid)) return certs.keys;
  const response = await fetch(googleEndpoints(env).certs).catch(() => null);
  const keys = ((await response?.json().catch(() => null)) as { keys?: Jwk[] } | null)?.keys ?? [];
  if (keys.length) certs = { keys, until: now + 3_600_000 };
  return keys;
}

/** What a Pub/Sub push from Gmail says: which mailbox changed, and its history id now. */
export function pushedMail(body: string): { mailbox: string; historyId: string } | null {
  try {
    const data = (JSON.parse(body) as { message?: { data?: string } }).message?.data;
    const said = JSON.parse(text(fromBase64Url(data!.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")))) as { emailAddress?: string; historyId?: string | number };
    return said.emailAddress && /^\d{1,20}$/.test(String(said.historyId)) ? { mailbox: said.emailAddress.toLowerCase(), historyId: String(said.historyId) } : null;
  } catch {
    return null;
  }
}

interface MailPart {
  mimeType?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string };
  parts?: MailPart[];
}

export interface MailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  payload?: MailPart;
}

const MAIL_TEXT_LIMIT = 4000;

/** The message's own words: its plain-text part, else its HTML part without tags, else Gmail's snippet. */
export function mailText(m: MailMessage): string {
  const find = (part: MailPart | undefined, type: string): string | null => {
    if (!part) return null;
    if (part.mimeType === type && part.body?.data) return text(fromBase64Url(part.body.data));
    for (const p of part.parts ?? []) {
      const found = find(p, type);
      if (found !== null) return found;
    }
    return null;
  };
  const plain = find(m.payload, "text/plain");
  const html = plain === null ? find(m.payload, "text/html") : null;
  const words = plain ?? (html === null ? entities(m.snippet ?? "") : entities(html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, "").replace(/<br\s*\/?>|<\/p>/gi, "\n").replace(/<[^>]+>/g, "")));
  const trimmed = words.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return trimmed.length > MAIL_TEXT_LIMIT ? `${trimmed.slice(0, MAIL_TEXT_LIMIT)}…` : trimmed;
}

/** Hands what happened at Google to the account's Desk; false when it could not take it. */
export async function happened(env: Env, account: AccountId, events: ConnectorEvent[], began: number): Promise<boolean> {
  const triggered = (await env.NOTICES?.trigger?.(account, events).catch(() => null)) ?? null;
  console.log(JSON.stringify({
    "event.name": "gateway.google_event",
    "gateway.kind": events[0]!.kind,
    "gateway.bots": events.length,
    "gateway.runs": triggered?.reduce((n, t) => n + t.runs, 0) ?? null,
    "gateway.delivered": triggered !== null,
    "gateway.ms": Date.now() - began,
  }));
  return triggered !== null;
}

/** What a new message in the inbox gives a rule: the sender as the actor, the mailbox as the place. */
export function mailHappening(m: MailMessage, mailbox: string) {
  const header = (name: string) => m.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
  const from = address(header("From"));
  const subject = header("Subject");
  const verified = vouched(header("Authentication-Results"), "mx.google.com");
  return {
    actor: { id: from.email, name: from.name || from.email, isOwner: verified && from.email === mailbox },
    place: mailbox,
    source: `Gmail from ${from.name || from.email || "someone"}: ${subject || "(no subject)"}`,
    text: mailText(m),
    fields: {
      from: from.email,
      from_name: from.name,
      to: header("To"),
      subject,
      id: m.id,
      thread_id: m.threadId,
      message_id: header("Message-ID"),
      verified: verified ? "yes" : "no",
      labels: (m.labelIds ?? []).join(","),
    } satisfies EventFields<"google.mail">,
  };
}

/** Whether a message added to the mailbox is new mail in the inbox, not the owner's own sent mail or a draft. */
export function inboxMail(labels: string[] | undefined): boolean {
  const l = labels ?? [];
  return l.includes("INBOX") && !l.some((x) => x === "SENT" || x === "DRAFT" || x === "SPAM" || x === "TRASH");
}

export interface CalendarEvent {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  attendees?: { email?: string }[];
}

/** An event that starts within SOON_MS of `now`, as `google.event_soon` gives it; null for any other (all-day,
 * cancelled, already started). The owner's own calendar, so the owner is the actor. */
export function soonHappening(e: CalendarEvent, mailbox: string, now: number) {
  const start = e.start?.dateTime ? Date.parse(e.start.dateTime) : NaN;
  if (e.status === "cancelled" || Number.isNaN(start) || start <= now || start > now + SOON_MS) return null;
  const title = e.summary ?? "(no title)";
  return {
    key: `${e.id}@${e.start!.dateTime}`,
    actor: { id: mailbox, name: mailbox, isOwner: true },
    place: mailbox,
    source: `Google Calendar: ${title}`,
    text: (e.description ?? "").slice(0, 4000),
    fields: {
      title,
      start: e.start!.dateTime!,
      end: e.end?.dateTime ?? "",
      location: e.location ?? "",
      link: e.htmlLink ?? "",
      minutes: String(Math.round((start - now) / 60_000)),
      event_id: e.id,
      attendees: (e.attendees ?? []).map((a) => a.email ?? "").filter(Boolean).slice(0, 20).join(","),
    } satisfies EventFields<"google.event_soon">,
  };
}

function address(value: string): { name: string; email: string } {
  const bracketed = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(value);
  if (bracketed) return { name: bracketed[1]!.trim(), email: bracketed[2]!.trim().toLowerCase() };
  return { name: "", email: value.trim().toLowerCase() };
}

function fromBase64Url(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "="));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

function text(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}
