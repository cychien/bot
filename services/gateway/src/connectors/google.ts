// The Google connector: an account grants Bucky Gmail, Calendar, and Drive once (OAuth, offline), and each bot is
// given the products it may use. The refresh token stays sealed in the account's Vault; an access token is minted from
// it there per call, so nothing on a machine ever holds either.
import type { Env } from "../env";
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
    userinfo: local ? `${local}/userinfo` : "https://openidconnect.googleapis.com/v1/userinfo",
    gmail: local ? `${local}/gmail/v1` : "https://gmail.googleapis.com/gmail/v1",
    calendar: local ? `${local}/calendar/v3` : "https://www.googleapis.com/calendar/v3",
    drive: local ? `${local}/drive/v3` : "https://www.googleapis.com/drive/v3",
  };
}

export const signGoogleState = (env: Env, state: LinkState) => signState(env, "google-link", state);
export const readGoogleState = (env: Env, value: string, now: number) => readState(env, "google-link", value, now);

export function connectUrl(env: Env, gatewayOrigin: string, state: string): string | null {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return null;
  const scope = [...IDENTITY_SCOPES, ...GOOGLE_PRODUCTS.flatMap((p) => PRODUCT_SCOPES[p])].join(" ");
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
}

/** The grant a consent's `code` buys: who it is (the ID token's subject and email, from userinfo with the new access
 * token), what it covers, and the refresh token, or why not. */
export async function exchangeCode(env: Env, gatewayOrigin: string, code: string): Promise<GoogleGrant | { error: string }> {
  const at = googleEndpoints(env);
  let tokens: { access_token?: string; refresh_token?: string; scope?: string; error?: string };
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
  return { subject: me.sub, email: me.email, products, refreshToken: tokens.refresh_token };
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
  if (body.error === "invalid_grant") return { error: "Google no longer accepts this account's grant. The owner connects Google again in the bot's settings.", revoked: true };
  return { error: `Google refused a new access token (${body.error ?? response.status}).`, revoked: false };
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
