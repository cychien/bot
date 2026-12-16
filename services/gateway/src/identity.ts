declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

export type AccountId = Brand<string, "AccountId">;
export type BotId = Brand<string, "BotId">;

export const FOUNDER = "owner" as AccountId;
export const ACCOUNT_ID = /^(?:owner|a[a-z2-7]{15})$/;
export const BOT_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const REVOCATION_LAG_MS = 60_000;

export interface Identity {
  account: AccountId;
  bot: BotId;
  legacyMachine?: string;
}

export interface TokenClaims {
  account: AccountId;
  bot: BotId;
  kid: string;
  epoch: number;
}

export interface SignedIn {
  account: AccountId;
  session: string;
  device: string;
}

const ACCOUNT_SESSION = /^cs2\.(owner|a[a-z2-7]{15})\.[A-Za-z0-9_-]{32,}$/;

/** The account a client session token belongs to: `cs2.<account>.<random>`, or the founder's older `cs_` tokens. */
export function sessionAccount(token: unknown): AccountId | null {
  if (typeof token !== "string") return null;
  if (token.startsWith("cs_")) return FOUNDER;
  const found = ACCOUNT_SESSION.exec(token);
  return found ? (found[1] as AccountId) : null;
}

export function legacyIdentity(machine: string): Identity {
  const bot = machine.replace(/^(bot|project)-(?=[a-z0-9][a-z0-9_-]{0,39}$)/, "");
  return { account: FOUNDER, bot: bot as BotId, legacyMachine: machine };
}

export function accountId(value: string): AccountId {
  if (typeof value !== "string" || !ACCOUNT_ID.test(value)) throw new Error("Invalid account");
  return value as AccountId;
}
