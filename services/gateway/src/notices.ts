// Telling the owner. Every approval request the ledger opens, and every decision on one, goes to chat (`NOTICES`), which
// shows it as a card in the chat of the bot that asked and settles the card on the decision. A machine asking again for a
// request still waiting announces it again, so its card comes back below the bot's latest words. A card carries no
// authority: the gateway decides, on a tap from a device signed in to the client.
import { FOUNDER } from "./identity";
import type { Notice } from "./contract";
import type { Env } from "./env";

/** Send `notice` to chat. Never throws: a failure is logged (`gateway.notify_failed`) and the call that caused the notice
 * goes on; the request is still on /admin and its link is in the answer the caller got. Call it under
 * `ctx.waitUntil`. */
export async function announce(env: Env, notice: Notice, account = FOUNDER): Promise<void> {
  if (!env.NOTICES) {
    console.log(JSON.stringify({ "event.name": "gateway.notify_misconfigured", missing: "NOTICES" }));
    return;
  }
  try {
    await env.NOTICES.notice(notice, account);
  } catch (error) {
    console.log(JSON.stringify({ "event.name": "gateway.notify_failed", error: String(error) }));
  }
}
