import { mustAsk } from "../call";
import { ASK_FIRST } from "../connector";
import type { Env } from "../env";
import { machineCaller, presentedToken } from "../tokens";
import { SESSION_HEADER, json, unauthorized } from "../util";
import { vault } from "../vault";
import type { Lent } from "./recipes";

export const KEYS_PATH = "/v1/machine/keys/";

/** Lends a key that is kept for programs to one command on the bot's own computer. */
export async function lendKey(request: Request, env: Env, id: string): Promise<Response> {
  const caller = await machineCaller(env, presentedToken(request), Date.now(), "keys");
  if (!caller) return unauthorized();
  const { account, bot } = caller.who;
  const answer = (lent: Lent, status: number) => json(lent, status, { "cache-control": "no-store" });
  const asks = await mustAsk(env, account, bot, request.headers.get(SESSION_HEADER));
  if (asks === null) return answer({ error: "Bucky could not check who set this run off, so nothing ran. Try again in a minute." }, 503);
  if (asks) return answer({ error: ASK_FIRST }, 403);
  const lent = await vault(env, account).lendConnector(account, bot, id);
  return answer(lent, "error" in lent ? 404 : 200);
}
