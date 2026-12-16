import type { AccountId } from "./identity";
import type { Env } from "./env";

const BOT_LIMITS = { free: 1, plus: 15, founder: 15 } as const;

export async function botLimit(env: Env, account: AccountId): Promise<number> {
  const plan = await env.DIRECTORY.prepare("SELECT plan FROM accounts WHERE id = ?").bind(account).first<string>("plan");
  if (!plan || !Object.hasOwn(BOT_LIMITS, plan)) throw new Error("Unknown account or plan");
  return BOT_LIMITS[plan as keyof typeof BOT_LIMITS];
}
