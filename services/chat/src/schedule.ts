// Scheduled runs. A schedule is a standing prompt with a cron expression; at each fire the Desk adds a turn to a new
// session in the schedule's own topic, on the cron lane, exactly as if the owner had typed the prompt there. The Desk's
// alarm is the only clock: no Worker cron trigger, so a schedule added in chat works at once and nothing else needs
// deploying. Every function here is pure.
import type { Lane } from "./model";
import type { TurnId } from "./wire";

export interface Schedule {
  id: string;
  /** Five-field cron, in the Desk's TIMEZONE. */
  cron: string;
  text: string;
  /** The topic the schedule's runs post to, created with the schedule. */
  chat: number;
  topic: number;
  lane: Lane;
  workspace: string;
  /** The fire time the last run was added for, so a fire is added once however often the alarm runs. */
  lastFiredAt: number | null;
  createdAt: number;
}

/** The problem with a cron expression, or null when it parses. */
export function cronProblem(cron: string): string | null {
  throw new Error("not implemented");
}

/** The first fire time strictly after `after`, in `timezone`. */
export function nextFire(cron: string, timezone: string, after: number): number {
  throw new Error("not implemented");
}

/** The fire due now, if any: the latest fire time in (lastFiredAt ?? createdAt, now]. Fires missed while the Desk was
 * idle collapse into one run: a daily report that was due twice runs once. */
export function dueFire(schedule: Schedule, timezone: string, now: number): number | null {
  throw new Error("not implemented");
}

/** The turn id of one fire: stable, so an alarm that runs twice adds the run once. */
export function fireTurnId(schedule: Schedule, fireAt: number): TurnId {
  return `cron:${schedule.id}:${fireAt}`;
}
