// Telling the owner. Every approval request the ledger opens, and every decision on one, goes out here, to exactly one
// channel, chosen by the phase (services/phase.json) and never by whether a binding exists: ntfy in phase 1, chat in
// phase 2. One approval is never announced twice. The card or push carries the passkey link; nothing here can approve
// anything.
import config from "../../phase.json";
import type { Notice } from "./contract";
import type { Env } from "./env";
import { grantAsks, usd } from "./util";

export type Phase = 1 | 2;

export const PHASE: Phase = config.phase === 2 ? 2 : 1;

/** Send `notice` to the phase's channel: phase 1 -> ntfy; phase 2 -> env.NOTICES, or ntfy and a logged
 * `gateway.notify_misconfigured` when the binding is missing. Never throws: a failure is logged
 * (`gateway.notify_failed`) and the call that caused the notice goes on; the request is still on /admin and its link is
 * in the answer the caller got. Call it under `ctx.waitUntil`. */
export async function announce(env: Env, notice: Notice, phase: Phase = PHASE): Promise<void> {
  const sink = phase === 2 ? env.NOTICES : undefined;
  if (phase === 2 && !sink) console.log(JSON.stringify({ "event.name": "gateway.notify_misconfigured", phase, missing: "NOTICES" }));
  const channel = sink ? "chat" : "ntfy";
  try {
    if (sink) await sink.notice(notice);
    else await ntfy(env, notice);
  } catch (error) {
    console.log(JSON.stringify({ "event.name": "gateway.notify_failed", channel, error: String(error) }));
  }
}

async function ntfy(env: Env, notice: Notice): Promise<void> {
  const message = ntfyMessage(notice);
  if (!message || !env.NTFY_TOPIC) return;
  const response = await fetch(`${env.NTFY_BASE || "https://ntfy.sh"}/${env.NTFY_TOPIC}`, {
    method: "POST",
    body: message.text,
    headers: {
      Title: message.title,
      Click: message.url,
      Priority: "high",
      Tags: "moneybag",
      Actions: `view, Open, ${message.url}`,
      ...(env.NTFY_TOKEN ? { Authorization: `Bearer ${env.NTFY_TOKEN}` } : {}),
    },
  });
  if (!response.ok) console.log(JSON.stringify({ "event.name": "gateway.notify_failed", channel: "ntfy", status: response.status }));
}

/** The ntfy push for a notice: title, body, the approve link as the click action. Only `ticket` and `grant` notices
 * push; a decision is news only to the chat. */
export function ntfyMessage(notice: Notice): { title: string; text: string; url: string } | null {
  if (notice.kind === "ticket") return { title: "Approve spending", text: `${usd(notice.priceUsd)} for ${notice.detail}`, url: notice.approveUrl };
  if (notice.kind === "grant") {
    return { title: `Allow a run to ${grantAsks(notice.capUsd, notice.commands)}`, text: `${notice.machine}: ${notice.label}`, url: notice.approveUrl };
  }
  return null;
}
