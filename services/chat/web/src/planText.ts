import { type BotUse, EXTRA_HOUR_USD, type ExtraHours, GB, type PlanView, SPACE_GB_DAY_MS, type SpaceUse } from "../../../gateway/src/meter";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

export const day = (at: number) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** To the whole minute, so what is used and what is left add up to what the plan includes. */
export function hours(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return [minutes >= 60 && `${Math.floor(minutes / 60)}h`, minutes % 60 > 0 && `${minutes % 60}m`].filter(Boolean).join(" ") || "0h";
}

export const dollars = (usd: number) => `$${Number.isInteger(usd) ? usd : usd.toFixed(2)}`;

const wholeMinutes = (seconds: number) => Math.floor(seconds / 60) * 60;

/** Of the hours the plan includes. */
export function leftSeconds({ includedSeconds, usedSeconds }: Pick<PlanView, "includedSeconds" | "usedSeconds">): number {
  return includedSeconds === null ? Infinity : Math.max(0, includedSeconds - wholeMinutes(usedSeconds));
}

export function botsLine({ bots, running }: Pick<PlanView, "bots" | "running">): string {
  const most = bots === null ? "Unlimited bots" : `Up to ${bots} bots`;
  return running === null ? most : `${most}, ${running} running at once`;
}

/** How long a bot's computer was on, and how many compute hours each of those hours took. */
export function onLine({ seconds, onSeconds, cloudSeconds }: Pick<BotUse, "seconds" | "onSeconds" | "cloudSeconds">): string {
  const cloud = cloudSeconds >= 60 ? `${hours(cloudSeconds)} in the cloud` : null;
  if (onSeconds < 60) return cloud ? `${cloud}.` : "On for less than a minute.";
  const speed = (seconds - cloudSeconds) / onSeconds;
  return `On for ${hours(onSeconds)} at ${speed < 0.1 ? "under 0.1" : speed.toFixed(1)}x${cloud ? `, and ${cloud}` : ""}.`;
}

/** What the time a bot's computer was on went to, the largest first. */
export function partsLine({ parts }: Pick<BotUse, "parts">): string | null {
  if (!parts) return null;
  const named = ([["Memory", parts.memory], ["processor", parts.cpu], ["disk", parts.disk]] as const).toSorted((a, b) => b[1] - a[1]);
  const text = named.map(([name, share]) => `${name.toLowerCase()} ${Math.round(share * 100)}%`).join(", ");
  return `${text[0]!.toUpperCase()}${text.slice(1)}.`;
}

/** Whether no bot can run: extra hours, where there are any, are used as well. */
export const usedUp = (view: PlanView) => view.includedSeconds !== null && view.includedSeconds + (view.extra?.seconds ?? 0) <= wholeMinutes(view.usedSeconds);

function comesIn(at: number, now: number): string {
  const left = at - now;
  if (left < HOUR) return "within the hour";
  if (left >= 36 * HOUR) return `in ${Math.round(left / DAY)} days`;
  const n = Math.round(left / HOUR);
  return n === 1 ? "in 1 hour" : `in ${n} hours`;
}

/** What is left of the plan's hours, and what comes next. */
export function hoursLine(view: PlanView, now: number): string {
  const [what, at] = view.endsAt === null ? ["Resets", view.periodEnd] : [`${view.name} ends`, view.endsAt];
  const next = `${what} ${comesIn(at, now)}, on ${day(at)}.`;
  if (usedUp(view)) return `All used, so your bots are paused and their work is saved. ${next}`;
  return `${leftSeconds(view) > 0 ? `${hours(leftSeconds(view))} left.` : "All used, so your bots go on with extra hours."} ${next}`;
}

/** What hours past the plan's cost, so far and at most. */
export function extraLine({ limitUsd, usd }: ExtraHours): string {
  const soFar = `${dollars(usd)}${limitUsd > 0 ? ` of ${dollars(limitUsd)}` : ""} used this month. You pay it with your next bill.`;
  if (limitUsd === 0) return usd > 0 ? `Off. ${soFar}` : "Off. Your bots pause once the hours of your plan are used up.";
  return usd > 0 ? soFar : `On. Once the hours of your plan are used up, each one more costs $${EXTRA_HOUR_USD.toFixed(2)}, up to ${dollars(limitUsd)} a month.`;
}

export function size(bytes: number): string {
  const gb = bytes / GB;
  if (gb > 0 && gb < 0.05) return "under 0.1 GB";
  return `${gb.toFixed(gb < 9.95 ? 1 : 0).replace(/\.0$/, "")} GB`;
}

/** What storing more than the plan includes means; null while it fits. */
export function overLine({ bytes, includedBytes, countsFrom }: SpaceUse, now: number): string | null {
  const over = bytes - includedBytes;
  if (over <= 0) return null;
  const seconds = Math.ceil((over / GB) * (SPACE_GB_DAY_MS / 1000));
  const uses = `${seconds < 60 ? `${seconds}s` : hours(seconds)} of compute time a day`;
  const more = `You store ${size(over)} more than your plan includes`;
  return `${countsFrom !== null && countsFrom > now ? `${more}. From ${day(countsFrom)}, it uses ${uses}.` : `${more}, which uses ${uses}.`} Nothing is deleted.`;
}

/** Whether the hours last at the account's recent pace; null while there is nothing to say. */
export function paceLine(view: PlanView): string | null {
  if (!view.forecast || leftSeconds(view) <= 0) return null;
  const { runsOutAt } = view.forecast;
  return `At the pace of the last 7 days, your hours ${runsOutAt === null ? "last until then" : `run out around ${day(runsOutAt)}`}.`;
}
