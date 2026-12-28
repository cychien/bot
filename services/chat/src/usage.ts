// What a schedule comes to in the account's compute hours, so its owner knows before it runs.
import { PROGRAM_DAY_MS, PROGRAM_RUN_MS } from "../../gateway/src/meter";
import { type AutomationBody, onComputer, parseCron, runsOn, waitEnd } from "./automations";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MONTH_MS = (365 / 12) * DAY_MS;
/** Stands in for a run that nobody has seen yet. */
const RUN_MS = 60_000;
/** Starting and stopping a computer, as measured on 2026-12-25 (spec/latency.md). A check there takes little more. */
const AROUND_MS = 5_000;

/** Null for one that takes under an hour a month, or in all when it stops waiting sooner, and for one that runs on no
 * schedule. `tookMs` is how long its last runs took. Of a computer it says only how long that is on: how many compute
 * hours it uses depends on what runs there. */
export function expectedUsage({ trigger, prompt, check }: Pick<AutomationBody, "trigger" | "prompt" | "check">, tookMs?: number, now = Date.now()): string | null {
  const month = trigger.on === "schedule" ? timesAMonth(trigger.cron) : null;
  if (month === null) return null;
  const end = waitEnd(trigger);
  const months = end === null ? 1 : Math.min(1, Math.max(0, end - now) / MONTH_MS);
  const [runs, days] = [month.runs * months, month.days * months];
  const inCloud = !!check && !onComputer(check);
  const each = inCloud ? PROGRAM_RUN_MS : check ? AROUND_MS : (tookMs ?? RUN_MS) + AROUND_MS;
  const hours = (runs * each + (inCloud ? days * PROGRAM_DAY_MS : 0)) / HOUR_MS;
  if (hours < 1) return null;
  const often = `runs about ${Math.round(runs).toLocaleString("en-US")} times ${months < 1 ? "until then" : "a month"}`;
  const rounded = hours < 10 ? Math.round(hours * 10) / 10 : Math.round(hours);
  const time = `${rounded.toLocaleString("en-US")} ${inCloud ? "compute " : ""}${rounded === 1 ? "hour" : "hours"}`;
  const uses = inCloud ? `uses about ${time}` : `keeps the computer on for about ${time}`;
  if (check) return `Its check ${often} and ${uses}.${prompt ? " Runs it starts add to that." : ""}`;
  return `It ${often}. At ${tookMs === undefined ? "one minute a run" : "the length of its last runs"} that ${uses}.`;
}

function timesAMonth(schedule: string): { runs: number; days: number } | null {
  const cron = parseCron(schedule);
  if (typeof cron === "string") return null;
  const days = Array.from({ length: 365 }, (_, day) => new Date(day * DAY_MS)).filter((date) => runsOn(cron, date)).length / 12;
  return { runs: days * cron.hours.length * cron.minutes.length, days };
}
