// Telling the owner. Every approval request the ledger opens, and every decision on one, goes out here, to exactly one
// channel, chosen by the phase (services/phase.json) and never by whether a binding exists: ntfy in phase 1, chat in
// phase 2. One approval is never announced twice. The card or push carries the passkey link; nothing here can approve
// anything.
import type { Notice } from "./contract";
import type { Env } from "./env";

/** Send `notice` to the phase's channel: phase 1 -> ntfy; phase 2 -> env.NOTICES, or ntfy and a logged
 * `gateway.notify_misconfigured` when the binding is missing. Never throws: a failure is logged
 * (`gateway.notify_failed`) and the call that caused the notice goes on; the request is still on /admin and its link is
 * in the 402 the caller got. Call it under `ctx.waitUntil`. */
export async function announce(env: Env, notice: Notice): Promise<void> {
  // try { phase === 2 && env.NOTICES ? await env.NOTICES.notice(notice) : await ntfy(env, notice) }
  // catch -> log { "event.name": "gateway.notify_failed", channel, error }
  throw new Error("not implemented");
}

/** The ntfy push for a notice, as `notify()` sends it today: title, body, the approve link as the click action. Only
 * `ticket` and `grant` notices push; a decision is news only to the chat. */
export function ntfyMessage(notice: Notice): { title: string; text: string; url: string } | null {
  // ticket -> { title: "Approve spending", text: `${usd(priceUsd)} for ${detail}`, url: approveUrl }
  // grant  -> { title: `Allow a run to ${grantAsks(capUsd, 0)}`, text: `${machine}: ${label}`, url: approveUrl }
  // decided -> null
  throw new Error("not implemented");
}
