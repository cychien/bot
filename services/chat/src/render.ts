// The lines the Desk writes into a bot's chat itself, as pure functions, so each is tested as a string.
import type { Notice } from "../../gateway/src/contract";
import type { CardView } from "./clientwire";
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

/** An approval as a card: what is asked, for how much, and by whom. Only the owner's passkey on the gateway decides it. */
export function clientCard(notice: Extract<Notice, { kind: "ticket" | "grant" }>): CardView {
  if (notice.kind === "ticket") {
    const detail = [`${notice.operation} · ${dollars(notice.priceUsd)}`, cut(notice.detail, 600), `from ${notice.machine}`].filter(Boolean).join("\n");
    return { id: notice.ticket, kind: "ticket", title: "Approve a paid call?", detail, state: "open", outcome: null, links: [] };
  }
  const asks = [notice.capUsd > 0 ? `up to ${dollars(notice.capUsd)}` : "", notice.commands ? `${notice.commands} command${notice.commands === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ");
  return { id: notice.grant, kind: "grant", title: "Allow a run budget?", detail: `${notice.label} · ${asks}\nfrom ${notice.machine}`, state: "open", outcome: null, links: [] };
}

/** Said once when a message waits on the subscription's usage limit. */
export function limitedLine(until: number, timezone: string): string {
  return `The usage limit lasts until ${clock(until, timezone)}; this message runs then.`;
}
