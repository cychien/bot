import { botLimit } from "./directory";
import type { OnBehalf } from "./contract";
import type { Env } from "./env";
import { ACCOUNT_ID, BOT_ID, FOUNDER, REVOCATION_LAG_MS, legacyIdentity, type AccountId, type BotId, type Identity, type TokenClaims } from "./identity";
import { ledger, type MachineKind, type TokenOwner } from "./ledger";
import { base64url, sha256 } from "./util";
import { vault } from "./vault";
import type { RuntimeLeases, RuntimeScope } from "./modelauth";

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
  if (token.startsWith("bks1.")) return (await runtimeCaller(env, token, "machine", now))?.caller.who ?? null;
  if (token.startsWith("sg_")) return (await legacyCaller(env, token))?.who ?? null;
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
  await vault(env, who.account).endBot(who.bot, who.account);
  epochs.delete(who.account);
}

const PLACEHOLDER = /^(?:sk-ant-(?:oat|api)\d\d-|sk-)bucky-/;

/** A bot token as a harness presents it: what a harness needs in a key's place is `placeholder(provider, token)`. */
export function placeholder(kind: "anthropic-key" | "anthropic-subscription" | "openai-key", token: string): string {
  return `${kind === "anthropic-key" ? "sk-ant-api03-" : kind === "anthropic-subscription" ? "sk-ant-oat01-" : "sk-"}bucky-${token}`;
}

/** Where a ChatGPT placeholder carries the bot token. */
const BOT_TOKEN_CLAIM = "https://hirebucky.com/bot_token";

/** What Codex is signed in with on a ChatGPT login: a token shaped like ChatGPT's own, whose claims Codex reads for
 * the account and plan, carrying the bot token in a claim of its own. Unsigned: nothing trusts it but the gateway,
 * which reads only the bot token from it and checks that. */
export function chatgptPlaceholder(token: string, account: { accountId: string; planType: string | null }, now: number): string {
  const at = Math.floor(now / 1000);
  const claims = {
    iss: "https://auth.openai.com",
    aud: ["https://api.openai.com/v1"],
    sub: "bucky",
    iat: at,
    nbf: at,
    exp: at + 365 * 86_400,
    "https://api.openai.com/auth": { chatgpt_account_id: account.accountId, ...(account.planType ? { chatgpt_plan_type: account.planType } : {}) },
    [BOT_TOKEN_CLAIM]: token,
  };
  const encoded = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
  return `${encoded({ alg: "none", typ: "JWT" })}.${encoded(claims)}.bucky`;
}

function placeholderClaim(raw: string): string | null {
  const parts = raw.split(".");
  if (parts.length !== 3 || parts[2] !== "bucky") return null;
  try {
    const claim = (JSON.parse(atob(parts[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>)[BOT_TOKEN_CLAIM];
    return typeof claim === "string" ? claim : null;
  } catch {
    return null;
  }
}

/** The bot token a request carries, wherever a harness or git puts a credential: `Authorization: Bearer`, `x-api-key`,
 * or Basic auth's password, unwrapped from its placeholder. */
export function presentedToken(request: Request): string | null {
  const authorization = request.headers.get("authorization") ?? "";
  let raw = /^Bearer\s+(\S+)$/i.exec(authorization)?.[1] ?? null;
  const basic = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(authorization)?.[1];
  if (!raw && basic) {
    try {
      const pair = atob(basic);
      raw = pair.slice(pair.indexOf(":") + 1) || null;
    } catch {
      raw = null;
    }
  }
  raw ??= request.headers.get("x-api-key");
  if (!raw) return null;
  return placeholderClaim(raw.trim()) ?? (raw.trim().replace(PLACEHOLDER, "") || null);
}

export interface MachineCaller {
  kind: MachineKind;
  who: Identity;
  expiresAt?: number;
  /** The token's epoch, which the Vault checks again before it lends a credential; null for a founder's legacy token. */
  epoch: number | null;
}

export async function legacyCaller(env: Env, token: string): Promise<MachineCaller | null> {
  return legacyPrincipal(await ledger(env).tokenOwner(token));
}

function legacyPrincipal(record: TokenOwner | null): MachineCaller | null {
  if (!record) return null;
  const who = legacyIdentity(record.name);
  if (record.bot !== null) {
    if (!BOT_ID.test(record.bot)) return null;
    return { who: { ...who, bot: record.bot as BotId }, kind: "bot", epoch: null };
  }
  return { who, kind: record.kind ?? "unclassified", epoch: null };
}

export async function boundCaller(env: Env, { account = FOUNDER, machine, credential }: OnBehalf): Promise<MachineCaller | null> {
  if (account === FOUNDER) {
    const record = await ledger(env).credentialOwner(credential);
    if (record) return record.name === machine ? legacyPrincipal(record) : null;
  }
  if (!env.TOKEN_KEYS || !BOT_ID.test(machine)) return null;
  const epoch = (await vault(env, account).epochs())[machine];
  if (!Number.isSafeInteger(epoch)) return null;
  const who = { account, bot: machine as BotId };
  const { keys } = await tokenKeys(env);
  for (const current of keys.keys()) {
    const token = await mintBotToken({ current, keys }, who, epoch);
    if (await sha256(token) === credential) return { kind: "bot", who, epoch };
  }
  return null;
}

export function canUseLegacyGithub(kind: MachineKind): boolean {
  return kind === "owner" || kind === "project";
}

const legacyCallers = new Map<string, { until: number; caller: MachineCaller | null }>();

/** Who a machine's token names, with no storage read on a warm isolate. A legacy `sg_` token is looked up in the founder
 * Ledger once per REVOCATION_LAG_MS, the same lag a revoked `bk1` token has. */
export async function machineCaller(env: Env, token: string | null, now: number, scope?: RuntimeScope): Promise<MachineCaller | null> {
  if (!token) return null;
  if (token.startsWith("bks1.")) {
    const verified = await runtimeCaller(env, token, scope ?? "machine", now);
    return verified?.caller ?? null;
  }
  if (token.startsWith("sg_")) {
    let held = legacyCallers.get(token);
    if (!held || held.until <= now) {
      held = { until: now + REVOCATION_LAG_MS, caller: await legacyCaller(env, token) };
      legacyCallers.set(token, held);
      if (legacyCallers.size > 5000) legacyCallers.delete(legacyCallers.keys().next().value!);
    }
    return held.caller;
  }
  if (!env.TOKEN_KEYS || !token.startsWith("bk1.")) return null;
  const claims = await verifyBotToken(await tokenKeys(env), token);
  if (!claims || !(await live(env, claims, now))) return null;
  return { kind: "bot", who: { account: claims.account, bot: claims.bot }, epoch: claims.epoch };
}

/** Forgets what this isolate knows of an account's epochs, after the Vault said a token is stale. */
export function dropEpochs(account: AccountId): void {
  epochs.delete(account);
}

const LEASE_MS = 5 * 60_000;
const SESSION_MS = 15 * 60_000;

async function signedValue(keys: TokenKeys, text: string): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", keys.keys.get(keys.current)!, encoder.encode(text));
  return text + "." + base64url(new Uint8Array(mac));
}

export async function machineLocator(env: Env, who: Identity, epoch: number, machine: string): Promise<string> {
  const keys = await tokenKeys(env);
  return signedValue(keys, ["bkl1", keys.current, who.account, who.bot, epoch, machine].join("."));
}

export async function machineSession(env: Env, locator: string, now: number) {
  const [prefix, kid, account, bot, generation, machine, mac, ...extra] = locator.split(".");
  const epoch = Number(generation);
  if (!env.TOKEN_KEYS || prefix !== "bkl1" || !KEY_ID.test(kid) || !ACCOUNT_ID.test(account) || !BOT_ID.test(bot) ||
      !Number.isSafeInteger(epoch) || epoch < 1 || !/^[a-z0-9-]{1,63}$/.test(machine) || !/^[A-Za-z0-9_-]{43}$/.test(mac) || extra.length) return null;
  const keys = await tokenKeys(env);
  const key = keys.keys.get(kid);
  if (!key) return null;
  try {
    if (!(await crypto.subtle.verify("HMAC", key, decode(mac), encoder.encode(locator.slice(0, -mac.length - 1))))) return null;
  } catch {
    return null;
  }
  const who = { account: account as AccountId, bot: bot as BotId };
  if ((await vault(env, who.account).epochs())[bot] !== epoch) return null;
  const expiresAt = now + SESSION_MS;
  const token = await signedValue(keys, ["bks1", keys.current, account, bot, epoch, "machine", expiresAt].join("."));
  return { who, machine, token, expiresAt };
}

export async function runtimeLeases(env: Env, caller: MachineCaller, now: number): Promise<RuntimeLeases> {
  if (caller.epoch === null) throw new Error("A runtime lease requires a versioned bot identity");
  const keys = await tokenKeys(env);
  const expiresAt = Math.min(now + LEASE_MS, caller.expiresAt ?? Infinity);
  const issue = (scope: RuntimeScope) => signedValue(keys, ["bks1", keys.current, caller.who.account, caller.who.bot, caller.epoch, scope, expiresAt].join("."));
  const [anthropic, openai, git, tools, logs, preview] = await Promise.all([issue("anthropic"), issue("openai"), issue("git"), issue("tools"), issue("logs"), issue("preview")]);
  return { expiresAt, anthropic, openai, git, tools, logs, preview };
}

async function runtimeCaller(env: Env, token: string, scope: RuntimeScope | "machine", now: number) {
  if (!env.TOKEN_KEYS) return null;
  const [prefix, kid, account, bot, generation, audience, expiry, mac, ...extra] = token.split(".");
  const epoch = Number(generation);
  const end = Number(expiry);
  if (prefix !== "bks1" || !kid || !account || !bot || !mac || extra.length || audience !== scope ||
      !KEY_ID.test(kid) || !ACCOUNT_ID.test(account) || !BOT_ID.test(bot) || !/^[A-Za-z0-9_-]{43}$/.test(mac) ||
      !Number.isSafeInteger(epoch) || epoch < 1 || !Number.isSafeInteger(end) || end <= now || end > now + (scope === "machine" ? SESSION_MS : LEASE_MS)) return null;
  const { keys } = await tokenKeys(env);
  const key = keys.get(kid);
  if (!key) return null;
  try {
    if (!(await crypto.subtle.verify("HMAC", key, decode(mac), encoder.encode(token.slice(0, -44))))) return null;
  } catch {
    return null;
  }
  const who = { account: account as AccountId, bot: bot as BotId };
  if (!(await live(env, { ...who, kid, epoch }, now))) return null;
  return { caller: { kind: "bot" as const, who, epoch, expiresAt: end }, kid, keys };
}

async function stableToolSessionCredential(keys: TokenKeys, who: Identity, epoch: number) {
  return sha256(await mintBotToken(keys, who, epoch));
}

export async function runtimeIdentity(env: Env, token: string, scope: "tools" | "logs", now: number) {
  const verified = await runtimeCaller(env, token, scope, now);
  if (!verified) return null;
  const { caller, kid, keys } = verified;
  const credential = scope === "tools" ? await stableToolSessionCredential({ current: kid, keys }, caller.who, caller.epoch) : "";
  return { ...caller.who, credential };
}
