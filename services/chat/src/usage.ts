// What a schedule comes to in the account's active time, so its owner knows before it runs.
import { CHECK_MS } from "../../gateway/src/meter";
import { type AutomationBody, onComputer, parseCron, runsOn } from "./automations";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Stands in for a run that nobody has seen yet. */
const RUN_MS = 60_000;
/** Starting and stopping a computer, as measured on 2026-12-25 (spec/latency.md). A check there takes little more. */
const AROUND_MS = 5_000;

/** Null for one that uses under an hour a month, or runs on no schedule. `tookMs` is how long its last runs took. */
export function expectedUsage({ trigger, prompt, check }: Pick<AutomationBody, "trigger" | "prompt" | "check">, tookMs?: number): string | null {
  const runs = trigger.on === "schedule" ? runsAMonth(trigger.cron) : null;
  if (runs === null) return null;
  const each = check ? (onComputer(check) ? AROUND_MS : CHECK_MS) : (tookMs ?? RUN_MS) + AROUND_MS;
  const hours = (runs * each) / HOUR_MS;
  if (hours < 1) return null;
  const often = `runs about ${Math.round(runs).toLocaleString("en-US")} times a month`;
  const rounded = hours < 10 ? Math.round(hours * 10) / 10 : Math.round(hours);
  const time = `about ${rounded.toLocaleString("en-US")} ${rounded === 1 ? "hour" : "hours"} of active time`;
  if (check) return `Its check ${often} and uses ${time}.${prompt ? " Runs it starts add to that." : ""}`;
  return `It ${often}. At ${tookMs === undefined ? "one minute a run" : "the length of its last runs"} that is ${time}.`;
}

function runsAMonth(schedule: string): number | null {
  const cron = parseCron(schedule);
  if (typeof cron === "string") return null;
  const days = Array.from({ length: 365 }, (_, day) => new Date(day * DAY_MS)).filter((date) => runsOn(cron, date)).length;
  return (days * cron.hours.length * cron.minutes.length) / 12;
}
