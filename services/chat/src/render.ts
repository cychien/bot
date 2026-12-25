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

/** An approval the gateway holds, as a line in the bot's chat: what is asked, for how much, by whom, and where the owner
 * decides it. Paid calls and run budgets have no card (spec/ability.md, Bucky's own cards). */
export function askedLine(notice: Extract<Notice, { kind: "ticket" | "grant" }>): string {
  if (notice.kind === "ticket") {
    return [`Needs your OK: ${notice.operation} · ${dollars(notice.priceUsd)}`, cut(notice.detail, 600), `from ${notice.machine}. Decide it at ${notice.approveUrl}`].filter(Boolean).join("\n");
  }
  const asks = [notice.capUsd > 0 ? `up to ${dollars(notice.capUsd)}` : "", notice.commands ? `${notice.commands} command${notice.commands === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ");
  return `Needs your OK: a run budget, ${notice.label} · ${asks}\nfrom ${notice.machine}. Decide it at ${notice.approveUrl}`;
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
