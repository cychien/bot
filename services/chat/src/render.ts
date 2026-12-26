// The lines the Desk writes into a bot's chat itself, as pure functions, so each is tested as a string.
import type { Notice } from "../../gateway/src/contract";
import { cut } from "./wire";

export function dollars(usd: number): string {
  return usd > 0 && usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/** "Dec 7 09:05" in the Desk's zone. */
export function clock(at: number, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: timezone, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .format(at)
    .replace(",", "");
}

/** An approval the gateway holds, as its card shows it: what is asked, for how much, by whom, and where the owner
 * decides it. */
export function approvalAsked(notice: Extract<Notice, { kind: "ticket" | "grant" }>): Record<string, string> {
  const where = { machine: notice.machine, url: notice.approveUrl };
  if (notice.kind === "ticket") return { title: `${notice.operation} · ${dollars(notice.priceUsd)}`, detail: cut(notice.detail, 600), ...where };
  const asks = [notice.capUsd > 0 ? `up to ${dollars(notice.capUsd)}` : "", notice.commands ? `${notice.commands} command${notice.commands === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ");
  return { title: `Run budget · ${asks}`, detail: notice.label, ...where };
}

/** Said once when a message waits on the subscription's usage limit. */
export function limitedLine(until: number, timezone: string): string {
  return `The usage limit lasts until ${clock(until, timezone)}, and the work goes on then.`;
}

/** When a paused bot goes on if its owner does nothing. */
export function resumesLine(firstStart: boolean, resetsAt: number, timezone: string): string {
  const day = new Intl.DateTimeFormat("en-US", { timeZone: timezone, month: "short", day: "numeric" }).format(resetsAt);
  return firstStart ? `It starts by itself when your hours reset on ${day}.` : `Its work is saved and goes on by itself when your hours reset on ${day}.`;
}
