import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { accountId, BOT_ID, type AccountId, type BotId } from "./identity";

export class Vault extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS bots (bot TEXT PRIMARY KEY, epoch INTEGER NOT NULL, ended_at INTEGER)");
  }

  async epochs(): Promise<Record<string, number>> {
    const rows = this.ctx.storage.sql.exec<{ bot: string; epoch: number }>("SELECT bot, epoch FROM bots WHERE ended_at IS NULL");
    return Object.fromEntries(rows.toArray().map(({ bot, epoch }) => [bot, epoch]));
  }

  async raiseEpoch(bot: BotId, maxBots: number): Promise<{ epoch: number } | { error: "bot_limit"; message: string }> {
    if (!BOT_ID.test(bot) || !Number.isSafeInteger(maxBots) || maxBots < 1) throw new Error("Invalid bot or plan limit");
    const row = this.ctx.storage.sql.exec<{ epoch: number }>(
      `INSERT INTO bots (bot, epoch)
       SELECT ?, 1 WHERE EXISTS (SELECT 1 FROM bots WHERE bot = ? AND ended_at IS NULL)
          OR (SELECT COUNT(*) FROM bots WHERE ended_at IS NULL) < ?
       ON CONFLICT(bot) DO UPDATE SET epoch = epoch + 1, ended_at = NULL RETURNING epoch`,
      bot, bot, maxBots,
    ).toArray()[0];
    return row ?? { error: "bot_limit" as const, message: `This plan allows ${maxBots} ${maxBots === 1 ? "bot" : "bots"}.` };
  }

  async endBot(bot: BotId): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE bots SET ended_at = ? WHERE bot = ? AND ended_at IS NULL", Date.now(), bot);
  }
}

export function vault(env: Env, account: AccountId) {
  return env.VAULT.getByName(accountId(account));
}
