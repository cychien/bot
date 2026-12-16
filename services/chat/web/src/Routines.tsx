import { useEffect, useRef, useState } from "react";
import type { Change, Item, Settings } from "../../src/config";
import { type AutomationBody, describeRule, describeSchedule } from "../../src/automations";

type Frequency = "day" | "weekdays" | "week" | "hour" | "custom";

interface Draft {
  key: string | null;
  title: string;
  frequency: Frequency;
  time: string;
  weekday: string;
  minute: string;
  cron: string;
  timezone: string;
  prompt: string;
  continues: boolean;
  paused: boolean;
}

type Routine = Extract<Item, { kind: "automation" }>;

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;

type Rule = Extract<Item, { kind: "automation" }>;

/** The bot's rules: what someone else's event sets off, in the words the owner allowed it in. The bot makes them;
 * the owner reads, pauses by asking, or removes them here. */
export function Rules({ info, offline, busy, apply }: { info: Settings; offline: boolean; busy: boolean; apply: (change: Change) => Promise<boolean> }) {
  const rules = info.items.filter((i): i is Rule => i.kind === "automation" && i.body.trigger.on === "event");
  if (rules.length === 0) return null;
  return (
    <section className="info-section">
      <div className="info-section-head">
        <h3>Rules</h3>
      </div>
      <ul className="library-list">
        {rules.map((r) => (
          <li key={r.key} className="library-row">
            <span className="library-text">
              <span className="library-name">{r.body.title}</span>
              <span className="library-detail">
                {describeRule(r.body.trigger as Extract<AutomationBody["trigger"], { on: "event" }>)}
                {!r.body.enabled && " · Paused"}
              </span>
            </span>
            <button className="quiet small-link" disabled={offline || busy} onClick={() => apply({ op: "remove", kind: "automation", key: r.key })}>
              Remove
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The bot's routines: what runs on a schedule, when it runs next, and a form to add or change one. */
export function Routines({ info, offline, busy, problem, apply }: { info: Settings; offline: boolean; busy: boolean; problem: string | null; apply: (change: Change) => Promise<boolean> }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const routines = info.items.filter((i): i is Routine => i.kind === "automation" && i.body.trigger.on === "schedule");

  useEffect(() => {
    if (draft) dialog.current?.showModal();
    else dialog.current?.close();
  }, [draft]);

  async function save() {
    if (!draft) return;
    const key = draft.key ?? freshKey(draft.title, new Set(info.items.filter((i) => i.kind === "automation").map((i) => i.key)));
    const existing = routines.find((r) => r.key === draft.key)?.body;
    const body: AutomationBody = {
      title: draft.title,
      prompt: draft.prompt,
      trigger: { on: "schedule", cron: cronOf(draft), timezone: draft.timezone },
      conversation: draft.continues ? "continue" : "new",
      harness: existing?.harness ?? null,
      model: existing?.model ?? null,
      effort: existing?.effort ?? null,
      enabled: !draft.paused,
    };
    if (await apply({ op: "put", item: { kind: "automation", key, body } })) setDraft(null);
  }

  return (
    <section className="info-section">
      <div className="info-section-head">
        <h3>Routines</h3>
        <button className="quiet small-link" disabled={offline} onClick={() => setDraft(blank())}>
          Add
        </button>
      </div>
      {routines.length === 0 ? (
        <p className="muted info-empty">Nothing runs on a schedule yet.</p>
      ) : (
        <ul className="library-list">
          {routines.map((r) => {
            const run = info.runs.find((x) => x.id === r.key);
            const trigger = r.body.trigger as Extract<AutomationBody["trigger"], { on: "schedule" }>;
            return (
              <li key={r.key}>
                <button className="library-row" disabled={offline} onClick={() => setDraft(draftOf(r))}>
                  <span className="library-text">
                    <span className="library-name">{r.body.title}</span>
                    <span className="library-detail">
                      {describeSchedule(trigger.cron)}
                      {trigger.timezone !== HERE && ` (${trigger.timezone})`}
                      {" · "}
                      {!r.body.enabled ? "Paused" : run?.nextRunAt ? `next ${nextLabel(run.nextRunAt)}` : "not scheduled"}
                    </span>
                  </span>
                  <span className="chevron" aria-hidden="true">
                    ›
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <dialog ref={dialog} className="confirm library-dialog info-dialog" aria-labelledby="routine-title" onClose={() => setDraft(null)}>
        {draft && (
          <form
            className="routine-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) void save();
            }}
          >
            <h3 id="routine-title">{draft.key ? draft.title || "Routine" : "New routine"}</h3>
            <label className="field-label">
              Name
              <input className="field" value={draft.title} maxLength={80} required placeholder="Morning brief" onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
            </label>
            <div className="routine-when">
              <label className="field-label">
                Runs
                <select className="field" value={draft.frequency} onChange={(e) => setDraft({ ...draft, frequency: e.target.value as Frequency })}>
                  <option value="day">Every day</option>
                  <option value="weekdays">Weekdays</option>
                  <option value="week">Every week</option>
                  <option value="hour">Every hour</option>
                  <option value="custom">Custom (cron)</option>
                </select>
              </label>
              {draft.frequency === "week" && (
                <label className="field-label">
                  On
                  <select className="field" value={draft.weekday} onChange={(e) => setDraft({ ...draft, weekday: e.target.value })}>
                    {WEEKDAYS.map((name, i) => (
                      <option key={name} value={String(i)}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {(draft.frequency === "day" || draft.frequency === "weekdays" || draft.frequency === "week") && (
                <label className="field-label">
                  At
                  <input className="field" type="time" required value={draft.time} onChange={(e) => setDraft({ ...draft, time: e.target.value })} />
                </label>
              )}
              {draft.frequency === "hour" && (
                <label className="field-label">
                  At minute
                  <input className="field" type="number" min={0} max={59} required value={draft.minute} onChange={(e) => setDraft({ ...draft, minute: e.target.value })} />
                </label>
              )}
              {draft.frequency === "custom" && (
                <label className="field-label">
                  Cron
                  <input
                    className="field code-field"
                    required
                    value={draft.cron}
                    placeholder="0 9 * * 1-5"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => setDraft({ ...draft, cron: e.target.value })}
                  />
                </label>
              )}
            </div>
            <p className="field-note muted">
              {draft.frequency === "custom" ? "Minute, hour, day of month, month, day of week. " : ""}Times are in {draft.timezone}.
            </p>
            <label className="field-label">
              What it does
              <textarea
                className="field"
                rows={6}
                required
                value={draft.prompt}
                placeholder="Summarize what came into my inbox overnight, and list what needs an answer today."
                onChange={(e) => setDraft({ ...draft, prompt: e.target.value })}
              />
            </label>
            <label className="check-label">
              <input type="checkbox" checked={draft.continues} onChange={(e) => setDraft({ ...draft, continues: e.target.checked })} />
              Keep one conversation across runs, so each run remembers the last
            </label>
            {draft.key && (
              <label className="check-label">
                <input type="checkbox" checked={draft.paused} onChange={(e) => setDraft({ ...draft, paused: e.target.checked })} />
                Paused
              </label>
            )}
            {problem && (
              <p className="error" role="alert">
                {problem}
              </p>
            )}
            <div className="confirm-actions">
              {draft.key && (
                <button
                  type="button"
                  className="quiet danger-text"
                  disabled={busy}
                  onClick={async () => {
                    if (await apply({ op: "remove", kind: "automation", key: draft.key! })) setDraft(null);
                  }}
                >
                  Remove
                </button>
              )}
              <button type="button" className="quiet" onClick={() => setDraft(null)}>
                Cancel
              </button>
              <button className="primary" disabled={busy || offline}>
                Save
              </button>
            </div>
          </form>
        )}
      </dialog>
    </section>
  );
}

function blank(): Draft {
  return { key: null, title: "", frequency: "day", time: "09:00", weekday: "1", minute: "0", cron: "0 9 * * *", timezone: HERE, prompt: "", continues: false, paused: false };
}

function draftOf(routine: Routine): Draft {
  const trigger = routine.body.trigger as Extract<AutomationBody["trigger"], { on: "schedule" }>;
  const base = { ...blank(), key: routine.key, title: routine.body.title, cron: trigger.cron, timezone: trigger.timezone, prompt: routine.body.prompt, continues: routine.body.conversation === "continue", paused: !routine.body.enabled };
  const pad = (n: string) => n.padStart(2, "0");
  const timed = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-6]|1-5)$/.exec(trigger.cron);
  if (timed) {
    const time = `${pad(timed[2]!)}:${pad(timed[1]!)}`;
    if (timed[3] === "*") return { ...base, frequency: "day", time };
    if (timed[3] === "1-5") return { ...base, frequency: "weekdays", time };
    return { ...base, frequency: "week", time, weekday: timed[3]! };
  }
  const hourly = /^(\d{1,2}) \* \* \* \*$/.exec(trigger.cron);
  if (hourly) return { ...base, frequency: "hour", minute: hourly[1]! };
  return { ...base, frequency: "custom" };
}

function cronOf(draft: Draft): string {
  const [hour, minute] = draft.time.split(":").map(Number);
  if (draft.frequency === "day") return `${minute} ${hour} * * *`;
  if (draft.frequency === "weekdays") return `${minute} ${hour} * * 1-5`;
  if (draft.frequency === "week") return `${minute} ${hour} * * ${draft.weekday}`;
  if (draft.frequency === "hour") return `${Number(draft.minute)} * * * *`;
  return draft.cron.trim();
}

/** A routine's id from its name: lowercase words joined by dashes, made unique among the bot's. */
function freshKey(title: string, taken: Set<string>): string {
  const base = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "routine";
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base}-${n}`;
  return key;
}

/** In the same words and 24-hour clock as the schedule beside it. */
function nextLabel(at: number): string {
  const sameDay = new Date(at).toDateString() === new Date().toDateString();
  const time = new Date(at).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return sameDay ? `today ${time}` : `${new Date(at).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })} ${time}`;
}
