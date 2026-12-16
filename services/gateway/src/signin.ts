// Google sign-in for the chat client. The state Google carries back is HMAC-signed with STATE_KEY, so nothing is
// stored before the account is known; its nonce is also the value of a short-lived cookie the client's Worker set on
// this browser, so a sign-in finishes only in the browser that started it.
import { accountOfGoogle, claimFounder, type GoogleProfile, signUp } from "./directory";
import type { Env } from "./env";
import type { AccountId } from "./identity";
import { SIGN_IN_REFUSALS, type SignInReason, type SignInRefusal } from "./signinText";
import { base64url } from "./util";

export const SIGN_IN_TTL_MS = 10 * 60_000;

const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

export interface SignInState {
  nonce: string;
  invite: string | null;
  device: string;
  next: string;
  expiresAt: number;
}

export type { SignInRefusal };

export type SignInFinished = { account: AccountId; next: string; device: string };

interface Google {
  clientId: string;
  clientSecret: string;
  auth: string;
  token: string;
  issuers: string[];
}

/** Google's endpoints, or a local fake's when GOOGLE_SIGNIN_API names one. */
function google(env: Env): Google | null {
  if (!env.GOOGLE_SIGNIN_CLIENT_ID || !env.GOOGLE_SIGNIN_CLIENT_SECRET || !env.STATE_KEY) return null;
  const fake = env.GOOGLE_SIGNIN_API ? new URL(env.GOOGLE_SIGNIN_API).origin : null;
  return {
    clientId: env.GOOGLE_SIGNIN_CLIENT_ID,
    clientSecret: env.GOOGLE_SIGNIN_CLIENT_SECRET,
    auth: fake ? `${fake}/o/oauth2/v2/auth` : GOOGLE_AUTH,
    token: fake ? `${fake}/token` : GOOGLE_TOKEN,
    issuers: fake ? [fake] : GOOGLE_ISSUERS,
  };
}

export function googleConfigured(env: Env): boolean {
  return google(env) !== null;
}

/** Where to go after signing in: a path on the client's own origin, nothing else. */
export function nextPath(value: unknown): string {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\") ? value.slice(0, 512) : "/";
}

async function stateKey(env: Env): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(`signin-state:${env.STATE_KEY}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function signState(env: Env, state: SignInState): Promise<string> {
  const body = base64url(JSON.stringify(state));
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await stateKey(env), new TextEncoder().encode(body)));
  return `${body}.${base64url(mac)}`;
}

export async function readState(env: Env, value: string, now: number): Promise<SignInState | null> {
  const [body, mac, extra] = typeof value === "string" ? value.split(".") : [];
  if (!body || !mac || extra !== undefined) return null;
  const valid = await crypto.subtle.verify("HMAC", await stateKey(env), unbase64url(mac), new TextEncoder().encode(body));
  if (!valid) return null;
  const state = JSON.parse(new TextDecoder().decode(unbase64url(body))) as SignInState;
  return state.expiresAt > now ? state : null;
}

function unbase64url(value: string): Uint8Array<ArrayBuffer> {
  const raw = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

function refused(reason: SignInReason): SignInRefusal {
  return { reason, error: SIGN_IN_REFUSALS[reason] };
}

const NOT_CONFIGURED = refused("not_configured");

export async function googleStart(
  env: Env,
  origin: string,
  ask: { nonce: string; invite: string | null; device: string; next: string },
  now: number,
): Promise<{ url: string } | SignInRefusal> {
  const g = google(env);
  if (!g) return NOT_CONFIGURED;
  const state = await signState(env, { nonce: ask.nonce, invite: ask.invite, device: ask.device, next: nextPath(ask.next), expiresAt: now + SIGN_IN_TTL_MS });
  const url = new URL(g.auth);
  url.search = new URLSearchParams({
    client_id: g.clientId,
    redirect_uri: callbackUrl(origin),
    response_type: "code",
    scope: "openid email profile",
    state,
    nonce: ask.nonce,
    prompt: "select_account",
  }).toString();
  return { url: url.href };
}

export function callbackUrl(origin: string): string {
  return `${origin}/v1/client/signin/callback`;
}

/** Google's answer to the client's callback: the account to sign in, found, claimed for the founder, or made from an
 * invite. The ID token comes straight from Google's token endpoint over TLS, so its claims are checked, not its
 * signature (OpenID Connect Core 3.1.3.7). */
export async function googleFinish(
  env: Env,
  origin: string,
  back: { code: string; state: string; nonce: string },
  now: number,
): Promise<SignInFinished | SignInRefusal> {
  const g = google(env);
  if (!g) return NOT_CONFIGURED;
  const state = await readState(env, back.state, now);
  if (!state || !back.nonce || state.nonce !== back.nonce) {
    return refused("signin_expired");
  }
  const profile = await exchange(g, origin, back.code, state.nonce, now);
  if (!profile) return refused("google_rejected");
  const found = (await accountOfGoogle(env, profile.sub)) ?? ((await claimFounder(env, profile, now)) ? await accountOfGoogle(env, profile.sub) : null);
  if (found) return { account: found, next: state.next, device: state.device };
  const made = await signUp(env, profile, state.invite, now);
  if ("reason" in made) return { reason: made.reason, error: made.message };
  return { account: made.account, next: state.next, device: state.device };
}

async function exchange(g: Google, origin: string, code: string, nonce: string, now: number): Promise<GoogleProfile | null> {
  if (typeof code !== "string" || !code) return null;
  const res = await fetch(g.token, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: g.clientId, client_secret: g.clientSecret, redirect_uri: callbackUrl(origin), grant_type: "authorization_code" }),
  });
  if (!res.ok) return null;
  const token = ((await res.json()) as { id_token?: unknown }).id_token;
  const payload = typeof token === "string" ? token.split(".")[1] : undefined;
  if (!payload) return null;
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(new TextDecoder().decode(unbase64url(payload))) as Record<string, unknown>;
  } catch {
    return null;
  }
  const ok =
    g.issuers.includes(String(claims.iss)) &&
    claims.aud === g.clientId &&
    typeof claims.exp === "number" &&
    claims.exp * 1000 > now &&
    claims.nonce === nonce &&
    claims.email_verified === true &&
    typeof claims.sub === "string" &&
    claims.sub !== "" &&
    typeof claims.email === "string";
  if (!ok) return null;
  const email = claims.email as string;
  return { sub: claims.sub as string, email, name: typeof claims.name === "string" && claims.name ? claims.name : email };
}
