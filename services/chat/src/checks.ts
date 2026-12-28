// An automation's check is a program its bot wrote, which runs ahead of any model: a script on the bot's computer, or
// JavaScript in the cloud (cloudChecks.ts), for which that computer sleeps on. The run waits here, under the id of the
// turn it may become, until the check found something (it starts) or nothing (it ends). An automation's checks go one at
// a time, as each reads the state the last one left. The program is read as it is sent, so an edit reaches the runs that
// still wait, and an answer from before the edit counts for nothing.
import { type Arrival, type ConnectorEvent, eventFields } from "../../gateway/src/connector";
import type { Automation, CheckResult, ScheduledRun } from "./automations";
import type { CheckInput } from "./cloudChecks";
import type { Standing } from "./rules";
import { type DeskFrame, INFORMATION_LIMIT, type TurnId, cut } from "./wire";

/** A check that takes down what runs it is not tried forever. */
const TRIES = 4;
/** One run a day mends a failing check. Short of a whole day, as tomorrow's may fail a little sooner after its time. */
const REPAIR_MS = 20 * 3600_000;

/** `onComputer`, for the check of an automation `a`. */
const ON_COMPUTER = "json_extract(a.body, '$.check') LIKE '#!%'";
const AUTOMATION = "JOIN automations a ON a.bot = c.bot AND a.id = c.automation";

export type Answer = { output: string; state: string; error?: undefined } | { output: string; error: string };
type Verdict = { run: false } | { run: true; result: CheckResult | null };

export interface WaitingCheck {
  id: TurnId;
  automation: Automation;
  due: number;
  missed: number;
  cause: { event: ConnectorEvent; standing: Standing } | null;
  state: string;
  edition: number;
  sent: number;
}

type Row = { id: string; body: string; due: number | null; missed: number; event: string | null; standing: string | null; check_state: string | null; check_edition: number; sent: number };

export class Checks {
  constructor(private readonly sql: SqlStorage) {}

  /** One still waiting covers this time too: a check says how things stand now. */
  schedule({ bot, automation, key, due, missed }: ScheduledRun, now: number): void {
    const merged = this.sql.exec("UPDATE checks SET due = ?, missed = missed + ? WHERE bot = ? AND automation = ? AND event IS NULL", due, missed + 1, bot, automation.id);
    if (merged.rowsWritten) return;
    this.sql.exec("INSERT INTO checks (id, bot, automation, due, missed, at) VALUES (?, ?, ?, ?, ?, ?)", key, bot, automation.id, due, missed, now);
  }

  /** False for an event that came before, which a provider sends again when in doubt. */
  event(id: TurnId, rule: Automation, event: ConnectorEvent, standing: Standing, now: number): boolean {
    if (!this.sql.exec("INSERT OR IGNORE INTO land_events (id, at) VALUES (?, ?)", `check:${id}`, now).rowsWritten) return false;
    this.sql.exec("INSERT INTO checks (id, bot, automation, event, standing, at) VALUES (?, ?, ?, ?, ?, ?)", id, event.bot, rule.id, JSON.stringify(event), standing, now);
    return true;
  }

  /** How many wait for the bot's computer. */
  waiting(bot: string): number {
    return this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM checks c ${AUTOMATION} WHERE c.bot = ? AND ${ON_COMPUTER}`, bot).one().n;
  }

  /** When a schedule needs the bot's computer next. */
  dueAt(bot: string): number | null {
    return this.sql.exec<{ at: number | null }>(`SELECT MIN(a.next_due) AS at FROM automations a WHERE a.bot = ? AND a.enabled = 1 AND ifnull(${ON_COMPUTER}, 1)`, bot).one().at;
  }

  /** The automations with one that the cloud has yet to answer. */
  inCloud(): { bot: string; automation: string }[] {
    return this.sql.exec<{ bot: string; automation: string }>(`SELECT DISTINCT c.bot, c.automation FROM checks c ${AUTOMATION} WHERE NOT ${ON_COMPUTER}`).toArray();
  }

  /** Every check of the bot's that runs in the cloud, by automation. */
  programs(bot: string): Record<string, string> {
    const rows = this.sql.exec<{ id: string; program: string }>(`SELECT a.id, json_extract(a.body, '$.check') AS program FROM automations a WHERE a.bot = ? AND a.enabled = 1 AND NOT ${ON_COMPUTER}`, bot);
    return Object.fromEntries(rows.toArray().map(({ id, program }) => [id, program]));
  }

  automations(bot: string): string[] {
    return this.sql.exec<{ automation: string }>("SELECT automation FROM checks WHERE bot = ? GROUP BY automation ORDER BY MIN(rowid)", bot).toArray().map((r) => r.automation);
  }

  next(bot: string, automation: string): WaitingCheck | null {
    const row = this.sql.exec<Row>(
      `SELECT c.*, a.body, a.check_state, a.check_edition FROM checks c ${AUTOMATION} WHERE c.bot = ? AND c.automation = ? ORDER BY c.rowid LIMIT 1`, bot, automation,
    ).toArray()[0];
    return row ? toCheck(row) : null;
  }

  ask(check: WaitingCheck, able: boolean): Extract<DeskFrame, { t: "check" }> | { problem: string } {
    if (!able) return { problem: "This computer's software is too old to run checks." };
    const input = this.tried(check);
    return input ? { t: "check", id: askId(check), script: check.automation.check!, ...input } : { problem: `This computer lost its connection ${TRIES} times while it ran.` };
  }

  look(check: WaitingCheck): CheckInput | { problem: string } {
    return this.tried(check) ?? { problem: `It was cut off ${TRIES} times while it ran.` };
  }

  /** It was not run after all, so that was no try. */
  held(check: WaitingCheck): void {
    this.sql.exec("UPDATE checks SET sent = ? WHERE id = ?", check.sent, check.id);
  }

  /** What the check is given, one more time: null once those are used up. */
  private tried(check: WaitingCheck): CheckInput | null {
    if (check.sent >= TRIES) return null;
    this.sql.exec("UPDATE checks SET sent = sent + 1 WHERE id = ?", check.id);
    const { trigger } = check.automation;
    return { state: check.state, ...(check.cause && { event: eventFile(check.cause.event) }), ...(trigger.on !== "event" && { timezone: trigger.timezone }) };
  }

  /** Null for an answer nobody waits for any more. */
  asked(bot: string, id: string): WaitingCheck | null {
    const [row] = this.sql.exec<{ automation: string }>("SELECT automation FROM checks WHERE bot = ? AND id = ?", bot, id.slice(0, id.lastIndexOf("@"))).toArray();
    const check = row ? this.next(bot, row.automation) : null;
    return check && askId(check) === id ? check : null;
  }

  /** `answer` is null when the automation has no check any more. */
  settle(bot: string, check: WaitingCheck, answer: Answer | null, now: number): Verdict {
    const { id, trigger } = check.automation;
    this.sql.exec("DELETE FROM checks WHERE id = ?", check.id);
    if (answer === null) return { run: true, result: null };
    if (answer.error === undefined) {
      this.sql.exec("UPDATE automations SET check_state = ?, checked_at = ?, check_error = NULL, check_told_at = NULL WHERE bot = ? AND id = ?", answer.state, now, bot, id);
      const output = answer.output.trim();
      return output ? { run: true, result: { output } } : { run: false };
    }
    const { output, error } = answer;
    const told = this.sql.exec<{ at: number | null }>("SELECT check_told_at AS at FROM automations WHERE bot = ? AND id = ?", bot, id).one().at;
    const repair = told === null || now - told >= REPAIR_MS;
    const shown = [error, cut(output.trim().split("\n").at(-1)!, 200)].filter(Boolean).join(" ");
    this.sql.exec("UPDATE automations SET checked_at = ?, check_error = ?, check_told_at = ? WHERE bot = ? AND id = ?", now, shown, repair ? now : told, bot, id);
    // The next scheduled check looks again, while an event or a one-time run passed over is lost.
    return repair || trigger.on !== "schedule" ? { run: true, result: { output, error, repair } } : { run: false };
  }
}

export const askId = (check: WaitingCheck) => `${check.id}@${check.edition}`;

function toCheck(row: Row): WaitingCheck {
  return {
    id: row.id, automation: JSON.parse(row.body) as Automation, due: row.due ?? 0, missed: row.missed,
    cause: row.event === null ? null : { event: JSON.parse(row.event) as ConnectorEvent, standing: row.standing as Standing },
    state: row.check_state ?? "", edition: row.check_edition, sent: row.sent,
  };
}

/** What a check of events is tried on: the last that came to its address, or a made-up one whose fields are all empty. */
export function trialEvent(kind: string, last?: Arrival): string {
  const empty = Object.fromEntries((eventFields(kind) ?? []).map((name) => [name, ""]));
  const { id, from, text, fields, at } = last ?? { id: "trial", from: null, text: "", fields: empty, at: 0 };
  return eventFile({ id, kind, at, actor: from ?? { id: "", name: "" }, place: "", source: "", text, fields });
}

type EventFile = Pick<ConnectorEvent, "id" | "place" | "source" | "text" | "fields" | "at"> & { kind: string; actor: { id: string; name: string } };

function eventFile({ id, kind, actor, place, source, text, fields, at }: EventFile): string {
  return JSON.stringify({ id, kind, at: new Date(at).toISOString(), from: actor, place, source, fields, text: cut(text, INFORMATION_LIMIT) });
}
