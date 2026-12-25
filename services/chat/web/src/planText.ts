import type { PlanView } from "../../../gateway/src/meter";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

export const day = (at: number) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** To the whole minute, so what is used and what is left add up to what the plan includes. */
export function hours(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return [minutes >= 60 && `${Math.floor(minutes / 60)}h`, minutes % 60 > 0 && `${minutes % 60}m`].filter(Boolean).join(" ") || "0h";
}

export function leftSeconds({ includedSeconds, usedSeconds }: Pick<PlanView, "includedSeconds" | "usedSeconds">): number {
  return includedSeconds === null ? Infinity : Math.max(0, includedSeconds - Math.floor(usedSeconds / 60) * 60);
}

export const usedUp = (view: PlanView) => leftSeconds(view) + view.addOnSeconds <= 0;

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
  const left = leftSeconds(view);
  if (left > 0) return `${hours(left)} left. ${next}`;
  return usedUp(view) ? `All used, so your bots are paused and their work is saved. ${next}` : `All used, so your add-on hours count now. ${next}`;
}

/** Whether the hours last at the account's recent pace; null while there is nothing to say. */
export function paceLine(view: PlanView): string | null {
  if (!view.forecast || usedUp(view)) return null;
  const { runsOutAt } = view.forecast;
  return `At the pace of the last 7 days, your hours ${runsOutAt === null ? "last until then" : `run out around ${day(runsOutAt)}`}.`;
}
