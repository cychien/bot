// A connector's link state: the account and bot a provider's redirect returns to, HMAC-signed with STATE_KEY under a
// purpose per connector, so a state one connector made opens nothing in another.
import type { AccountId, BotId } from "../identity";
import type { Env } from "../env";

export interface LinkState {
  account: AccountId;
  bot: BotId;
  expiresAt: number;
  /** The owner set out from Bucky's own app, and goes back there instead of to the web. */
  app?: true;
}

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (value: string) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function stateKey(env: Env, purpose: string): Promise<CryptoKey> {
  if (!env.STATE_KEY) throw new Error("STATE_KEY is not set");
  return crypto.subtle.importKey("raw", new TextEncoder().encode(`${purpose}:${env.STATE_KEY}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function signState(env: Env, purpose: string, state: LinkState): Promise<string> {
  const body = b64(new TextEncoder().encode(JSON.stringify(state)));
  return `${body}.${b64(new Uint8Array(await crypto.subtle.sign("HMAC", await stateKey(env, purpose), new TextEncoder().encode(body))))}`;
}

export async function readState(env: Env, purpose: string, value: string, now: number): Promise<LinkState | null> {
  const [body, mac, extra] = value.split(".");
  if (!body || !mac || extra !== undefined || !env.STATE_KEY) return null;
  try {
    if (!(await crypto.subtle.verify("HMAC", await stateKey(env, purpose), unb64(mac), new TextEncoder().encode(body)))) return null;
    const state = JSON.parse(new TextDecoder().decode(unb64(body))) as LinkState;
    return state.expiresAt > now ? state : null;
  } catch {
    return null;
  }
}
