import { Clock01Icon, Delete02Icon, FlashIcon, PlusSignIcon } from "@hugeicons/core-free-icons";
import { useId, useState } from "react";
import type { Change, Item, Settings } from "../../src/config";
import { type AutomationBody, describeRule, describeSchedule } from "../../src/automations";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Field, Input, Textarea } from "./ui/field";
import { Icon } from "./ui/icon";
import { BigButton, Empty, Group, Hint, List, Row, RowIcon, Toggle } from "./ui/panel";
import { Select } from "./ui/select";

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

/** The bot's automations: routines that run on a schedule, and rules that someone else's event sets off. The owner
 * makes and edits routines here; the bot makes rules, and the owner pauses or removes them here. */
export function Automations({ info, offline, busy, apply }: { info: Settings; offline: boolean; busy: boolean; apply: (change: Change) => Promise<boolean> }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const id = useId();
  const automations = info.items.filter((i): i is Routine => i.kind === "automation");
  const routines = automations.filter((r) => r.body.trigger.on === "schedule");
  const rules = automations.filter((r) => r.body.trigger.on === "event");

  async function save() {
    if (!draft) return;
    const key = draft.key ?? freshKey(draft.title, new Set(automations.map((i) => i.key)));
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
    await act({ op: "put", item: { kind: "automation", key, body } });
  }

  async function act(change: Change) {
    setProblem(null);
    if (await apply(change)) setDraft(null);
    else setProblem("Could not save. Check the connection and try again.");
  }

  const toggle = (r: Routine, on: boolean) => void apply({ op: "put", item: { kind: "automation", key: r.key, body: { ...r.body, enabled: on } } });

  return (
    <>
      <Group title="Routines">
        {routines.length === 0 ? (
          <Empty>Nothing runs on a schedule yet.</Empty>
        ) : (
          <List>
            {routines.map((r) => {
              const run = info.runs.find((x) => x.id === r.key);
              const trigger = r.body.trigger as Extract<AutomationBody["trigger"], { on: "schedule" }>;
              return (
                <div key={r.key} className="flex items-center pr-3.5">
                  <div className="min-w-0 flex-1">
                    <Row
                      lead={<RowIcon icon={Clock01Icon} />}
                      title={r.body.title}
                      detail={`${describeSchedule(trigger.cron)}${trigger.timezone !== HERE ? ` · ${trigger.timezone}` : ""} · ${!r.body.enabled ? "Paused" : run?.nextRunAt ? `next ${nextLabel(run.nextRunAt)}` : "not scheduled"}`}
                      trail={<span />}
                      onClick={() => {
                        setProblem(null);
                        setDraft(draftOf(r));
                      }}
                      disabled={offline}
                    />
                  </div>
                  <Toggle on={r.body.enabled} label={`${r.body.title} runs`} disabled={offline || busy} onChange={(on) => toggle(r, on)} />
                </div>
              );
            })}
          </List>
        )}
      </Group>
      {rules.length > 0 && (
        <Group title="Triggers">
          <List>
            {rules.map((r) => (
              <div key={r.key}>
              <Row
                lead={<RowIcon icon={FlashIcon} />}
                title={r.body.title}
                detail={describeRule(r.body.trigger as Extract<AutomationBody["trigger"], { on: "event" }>)}
                trail={
                  <span className="flex items-center gap-2">
                    <button
                      type="button"
                      aria-label={`Remove ${r.body.title}`}
                      title="Remove"
                      disabled={offline || busy}
                      onClick={() => void apply({ op: "remove", kind: "automation", key: r.key })}
                      className="m-0 grid size-7 cursor-pointer place-items-center rounded-md border-0 bg-transparent p-0 text-ink-3 outline-none hover:bg-subtle hover:text-ink focus-visible:shadow-focus disabled:cursor-default disabled:opacity-45"
                    >
                      <Icon icon={Delete02Icon} size={15} />
                    </button>
                    <Toggle on={r.body.enabled} label={`${r.body.title} runs`} disabled={offline || busy} onChange={(on) => toggle(r, on)} />
                  </span>
                }
              />
              <details className="px-3.5 pb-3 text-12 leading-relaxed text-ink-2">
                <summary className="cursor-pointer">Trigger and prompt</summary>
                <p className="my-1">{describeRule(r.body.trigger as Extract<AutomationBody["trigger"], { on: "event" }>)}</p>
                <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{r.body.prompt}</p>
              </details>
              </div>
            ))}
          </List>
        </Group>
      )}
      <BigButton icon={PlusSignIcon} disabled={offline} onClick={() => {
        setProblem(null);
        setDraft(blank());
      }}>
        New automation
      </BigButton>
      <Hint center>A routine runs on its own schedule. You can ask the bot in chat to make a trigger that runs when something happens.</Hint>

      <Dialog
        open={draft !== null}
        onOpenChange={(open) => !open && setDraft(null)}
        title={draft?.key ? draft.title || "Routine" : "New routine"}
        width={520}
        footer={
          draft && (
            <>
              {draft.key && (
                <Button variant="ghost" className="mr-auto text-bad! hover:text-bad!" disabled={busy} onClick={() => void act({ op: "remove", kind: "automation", key: draft.key! })}>
                  Remove
                </Button>
              )}
              <Button variant="ghost" onClick={() => setDraft(null)}>
                Cancel
              </Button>
              <Button variant="primary" type="submit" form={`${id}-form`} loading={busy} disabled={offline}>
                Save
              </Button>
            </>
          )
        }
      >
        {draft && (
          <form
            id={`${id}-form`}
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) void save();
            }}
          >
            <Field label="Name" required htmlFor={`${id}-title`}>
              <Input id={`${id}-title`} value={draft.title} maxLength={80} required placeholder="Morning brief" onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Runs">
                <Select<Frequency>
                  label="Runs"
                  value={draft.frequency}
                  onChange={(frequency) => setDraft({ ...draft, frequency })}
                  options={[
                    { value: "day", label: "Every day" },
                    { value: "weekdays", label: "Weekdays" },
                    { value: "week", label: "Every week" },
                    { value: "hour", label: "Every hour" },
                    { value: "custom", label: "Custom (cron)" },
                  ]}
                />
              </Field>
              {draft.frequency === "week" && (
                <Field label="On">
                  <Select label="On" value={draft.weekday} onChange={(weekday) => setDraft({ ...draft, weekday })} options={WEEKDAYS.map((name, i) => ({ value: String(i), label: name }))} />
                </Field>
              )}
              {(draft.frequency === "day" || draft.frequency === "weekdays" || draft.frequency === "week") && (
                <Field label="At" htmlFor={`${id}-time`}>
                  <Input id={`${id}-time`} type="time" required value={draft.time} onChange={(e) => setDraft({ ...draft, time: e.target.value })} />
                </Field>
              )}
              {draft.frequency === "hour" && (
                <Field label="At minute" htmlFor={`${id}-minute`}>
                  <Input id={`${id}-minute`} type="number" min={0} max={59} required value={draft.minute} onChange={(e) => setDraft({ ...draft, minute: e.target.value })} />
                </Field>
              )}
              {draft.frequency === "custom" && (
                <Field label="Cron" htmlFor={`${id}-cron`}>
                  <Input id={`${id}-cron`} mono required value={draft.cron} placeholder="0 9 * * 1-5" autoCapitalize="off" autoCorrect="off" spellCheck={false} onChange={(e) => setDraft({ ...draft, cron: e.target.value })} />
                </Field>
              )}
            </div>
            <p className="m-0 -mt-2 text-12 text-ink-3">
              {draft.frequency === "custom" ? "Minute, hour, day of month, month, day of week. " : ""}Times are in {draft.timezone}.
            </p>
            <Field label="What it does" required htmlFor={`${id}-prompt`}>
              <Textarea
                id={`${id}-prompt`}
                rows={5}
                required
                value={draft.prompt}
                placeholder="Summarize what came into my inbox overnight, and list what needs an answer today."
                onChange={(e) => setDraft({ ...draft, prompt: e.target.value })}
              />
            </Field>
            <Check checked={draft.continues} onChange={(continues) => setDraft({ ...draft, continues })}>
              Keep one conversation across runs, so each run remembers the last
            </Check>
            {problem && (
              <p role="alert" className="m-0 text-13 text-bad">
                {problem}
              </p>
            )}
          </form>
        )}
      </Dialog>
    </>
  );
}

function Check({ checked, onChange, children }: { checked: boolean; onChange: (checked: boolean) => void; children: React.ReactNode }) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 text-14 text-ink">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="m-0 mt-1 size-4 shrink-0 accent-[var(--color-ink)]" />
      <span>{children}</span>
    </label>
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
