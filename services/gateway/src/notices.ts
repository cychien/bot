// Telling the owner. Every approval request the ledger opens, and every decision on one, goes out here, to exactly one
// channel, chosen by the phase (services/phase.json) and never by whether a binding exists: a Telegram message from the
// owner's bot in phase 1, chat in phase 2. One approval is never announced twice. The message or card carries the
// passkey link; nothing here can approve anything.
import config from "../../phase.json";
import type { Notice } from "./contract";
import type { Env } from "./env";
import { grantAsks, usd } from "./util";

export type Phase = 1 | 2;

export const PHASE: Phase = config.phase === 2 ? 2 : 1;

/** Send `notice` to the phase's channel: phase 1 -> the owner's Telegram chat; phase 2 -> env.NOTICES, or Telegram and
 * a logged `gateway.notify_misconfigured` when the binding is missing. Never throws: a failure is logged
 * (`gateway.notify_failed`) and the call that caused the notice goes on; the request is still on /admin and its link is
 * in the answer the caller got. Call it under `ctx.waitUntil`. */
export async function announce(env: Env, notice: Notice, phase: Phase = PHASE): Promise<void> {
  const sink = phase === 2 ? env.NOTICES : undefined;
  if (phase === 2 && !sink) console.log(JSON.stringify({ "event.name": "gateway.notify_misconfigured", phase, missing: "NOTICES" }));
  const channel = sink ? "chat" : "telegram";
  try {
    if (sink) await sink.notice(notice);
    else await telegram(env, notice);
  } catch (error) {
    console.log(JSON.stringify({ "event.name": "gateway.notify_failed", channel, error: String(error) }));
  }
}

async function telegram(env: Env, notice: Notice): Promise<void> {
  const message = ownerMessage(notice);
  if (!message || !env.TELEGRAM_API_TOKEN || !env.OWNER_TELEGRAM_ID) return;
  const response = await fetch(`${env.TELEGRAM_API_BASE || "https://api.telegram.org"}/bot${env.TELEGRAM_API_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: Number(env.OWNER_TELEGRAM_ID),
      text: `${message.title}\n${message.text}`,
      reply_markup: { inline_keyboard: [[{ text: "Open", url: message.url }]] },
    }),
  });
  if (!response.ok) {
    const reason = (await response.text()).slice(0, 300);
    console.log(JSON.stringify({ "event.name": "gateway.notify_failed", channel: "telegram", status: response.status, reason }));
  }
}

/** The owner's message for a notice: title, body, and the approve link as its button. Only `ticket` and `grant`
 * notices are sent; a decision is news only to the chat. */
export function ownerMessage(notice: Notice): { title: string; text: string; url: string } | null {
  if (notice.kind === "ticket") return { title: "Approve spending", text: `${usd(notice.priceUsd)} for ${notice.detail}`, url: notice.approveUrl };
  if (notice.kind === "grant") {
    return { title: `Allow a run to ${grantAsks(notice.capUsd, notice.commands)}`, text: `${notice.machine}: ${notice.label}`, url: notice.approveUrl };
  }
  return null;
}
