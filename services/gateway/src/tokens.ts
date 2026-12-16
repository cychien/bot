import { botLimit } from "./directory";
import type { Env } from "./env";
import { ACCOUNT_ID, BOT_ID, REVOCATION_LAG_MS, legacyIdentity, type AccountId, type BotId, type Identity, type TokenClaims } from "./identity";
import { ledger } from "./ledger";
import { base64url } from "./util";
import { vault } from "./vault";

const encoder = new TextEncoder();
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;

interface TokenKeys {
  current: string;
  keys: ReadonlyMap<string, CryptoKey>;
}

function decode(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid base64url");
  const bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  if (base64url(bytes) !== value) throw new Error("Noncanonical base64url");
  return bytes;
}

async function importKeys(config: string): Promise<TokenKeys> {
  const keys = new Map<string, CryptoKey>();
  for (const pair of config.split(",")) {
    const [kid, secret, ...extra] = pair.split(":");
    if (!KEY_ID.test(kid) || keys.has(kid) || extra.length || !secret) throw new Error("Invalid TOKEN_KEYS");
    const raw = decode(secret);
    if (raw.length < 32) throw new Error("Token keys must have at least 32 bytes");
    keys.set(kid, await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]));
  }
  return { current: keys.keys().next().value!, keys };
}

let ring: { config: string; keys: Promise<TokenKeys> } | undefined;

export function tokenKeys(env: Env): Promise<TokenKeys> {
  const config = env.TOKEN_KEYS ?? "";
  if (ring?.config !== config) ring = { config, keys: importKeys(config) };
  return ring.keys;
}

export function parseBotToken(token: string) {
  const [prefix, kid, account, bot, generation, mac, ...extra] = token.split(".");
  if (prefix !== "bk1" || !mac || extra.length || !KEY_ID.test(kid) || !ACCOUNT_ID.test(account) || !BOT_ID.test(bot)) return null;
  const epoch = Number(generation);
  if (!Number.isSafeInteger(epoch) || epoch < 1 || String(epoch) !== generation || !/^[A-Za-z0-9_-]{43}$/.test(mac)) return null;
  return { kid, account: account as AccountId, bot: bot as BotId, epoch, signed: token.slice(0, -44), mac };
}

export async function mintBotToken(keys: TokenKeys, who: Identity, epoch: number): Promise<string> {
  if (!ACCOUNT_ID.test(who.account) || !BOT_ID.test(who.bot) || !Number.isSafeInteger(epoch) || epoch < 1) throw new Error("Invalid token claims");
  const signed = `bk1.${keys.current}.${who.account}.${who.bot}.${epoch}`;
  const mac = await crypto.subtle.sign("HMAC", keys.keys.get(keys.current)!, encoder.encode(signed));
  return `${signed}.${base64url(new Uint8Array(mac))}`;
}

export async function verifyBotToken(keys: TokenKeys, token: string): Promise<TokenClaims | null> {
  const parsed = parseBotToken(token);
  if (!parsed) return null;
  const { signed, mac, ...claims } = parsed;
  const key = keys.keys.get(claims.kid);
  if (!key) return null;
  try {
    return await crypto.subtle.verify("HMAC", key, decode(mac), encoder.encode(signed)) ? claims : null;
  } catch {
    return null;
  }
}

const epochs = new Map<AccountId, { until: number; values: Promise<Record<string, number>> }>();

export async function live(env: Env, claims: TokenClaims, now: number): Promise<boolean> {
  const { account, bot, epoch } = claims;
  let entry = epochs.get(account);
  epochs.delete(account);
  if (!entry || entry.until <= now) {
    const values = vault(env, account).epochs();
    entry = { until: now + REVOCATION_LAG_MS, values };
    values.catch(() => {
      if (epochs.get(account)?.values === values) epochs.delete(account);
    });
  }
  epochs.set(account, entry);
  if (epochs.size > 5000) epochs.delete(epochs.keys().next().value!);
  return (await entry.values)[bot] === epoch;
}

export async function identify(env: Env, token: string, now: number): Promise<Identity | null> {
  if (typeof token !== "string") return null;
  if (token.startsWith("sg_")) {
    const machine = await ledger(env).tokenName(token);
    return machine ? legacyIdentity(machine) : null;
  }
  if (!env.TOKEN_KEYS || !token.startsWith("bk1.")) return null;
  const claims = await verifyBotToken(await tokenKeys(env), token);
  if (!claims || !(await live(env, claims, now))) return null;
  return { account: claims.account, bot: claims.bot };
}

export async function issueBotToken(env: Env, who: Identity) {
  const keys = await tokenKeys(env);
  const result = await vault(env, who.account).raiseEpoch(who.bot, await botLimit(env, who.account));
  if ("error" in result) return result;
  epochs.delete(who.account);
  return { ...result, token: await mintBotToken(keys, who, result.epoch) };
}

export async function revokeBot(env: Env, who: Identity): Promise<void> {
  await vault(env, who.account).endBot(who.bot);
  epochs.delete(who.account);
}
