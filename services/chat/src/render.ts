// The lines the Desk writes into a bot's chat itself, as pure functions, so each is tested as a string.
import type { Notice } from "../../gateway/src/contract";
import type { HoursNotice, SpaceNotice } from "../../gateway/src/machine";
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

const dayOf = (at: number, timezone: string) => new Intl.DateTimeFormat("en-US", { timeZone: timezone, month: "short", day: "numeric" }).format(at);

/** Said once a month each: most of the account's compute hours are used, and each one from now on is charged. */
export function hoursUsedLine({ kind, includedHours, extra, resetsAt }: HoursNotice, timezone: string): string {
  const reset = dayOf(resetsAt, timezone);
  const price = extra && `costs ${dollars(extra.hourUsd)}, up to your limit of ${dollars(extra.limitUsd).replace(".00", "")} this month`;
  if (kind === "extra") return `This month’s ${includedHours} compute hours are used up. Each hour until they reset on ${reset} ${price}.`;
  const then = price ? `Each hour after them ${price}.` : `Once they are used up, your bots pause until they reset on ${reset}.`;
  return `Your bots used 80% of this month’s ${includedHours} compute hours. ${then}`;
}

/** Said once a month while the account stores more than its plan includes. */
export function spaceLine({ bytes, includedBytes, countsFrom, gbDaySeconds }: SpaceNotice, timezone: string, now: number): string {
  const gb = (size: number) => `${Math.round(size / 1024 ** 3)} GB`;
  const from = countsFrom > now ? `From ${dayOf(countsFrom, timezone)}, each` : "Each";
  return `Your bots’ disks and the files in your chats take ${gb(bytes)}, and your plan includes ${gb(includedBytes)}. ${from} GB past that uses ${gbDaySeconds} seconds of compute time a day. Nothing is deleted.`;
}

/** When a paused bot goes on if its owner does nothing. */
export function resumesLine(firstStart: boolean, resetsAt: number, timezone: string): string {
  const day = dayOf(resetsAt, timezone);
  return firstStart ? `It starts by itself when your hours reset on ${day}.` : `Its work is saved and goes on by itself when your hours reset on ${day}.`;
}
