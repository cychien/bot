import { useEffect, useId, useState } from "react";
import { ALERT_LIMIT, type AlertRule, type AutomationBody, type AutomationRun, describeRule, describeSchedule, localTime, onceAt, sendsToInbox, setOffByOthers, waitEnd } from "../../src/automations";
import type { Change, Item, Settings } from "../../src/config";
import { expectedUsage } from "../../src/usage";
import { CHECK_LIMIT } from "../../src/wire";
import { ago, momentWithin } from "./ago";
import type { Apply } from "./api";
import { Button } from "./ui/button";
import { cx } from "./ui/cx";
import { DatePicker } from "./ui/date-picker";
import { Dialog } from "./ui/dialog";
import { Checkbox, Field, Input, Textarea } from "./ui/field";
import { Problem, Toggle } from "./ui/panel";
import { Select } from "./ui/select";
import { TimePicker } from "./ui/time-picker";

type Frequency = "once" | "day" | "weekdays" | "week" | "hour" | "custom";

interface Draft {
  key: string | null;
  title: string;
  frequency: Frequency;
  date: string;
  time: string;
  weekday: string;
  minute: string;
  cron: string;
  timezone: string;
  prompt: string;
  check: string;
  conversation: AutomationBody["conversation"];
  inbox?: boolean;
  alert?: AlertRule;
  acts?: boolean;
  paused: boolean;
}

export type Routine = Extract<Item, { kind: "automation" }>;
export type Trigger = AutomationBody["trigger"];
export type Schedule = Extract<Trigger, { on: "schedule" }>;

const ASKS = "Ask before it sends or changes anything";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;

export const automationsIn = (info: Settings) => info.items.filter((i): i is Routine => i.kind === "automation");

export const ruleInWords = (info: Settings, trigger: Extract<Trigger, { on: "event" }>) =>
  describeRule(trigger, info.connections?.find((c) => c.id === trigger.connection && c.address)?.label);

/** What to open, once for each new object. A null routine is one to make. */
export interface OpenedAutomation {
  routine: Routine | null;
}

/** One automation: what a chat waits for, a rule, or a routine, which the owner can also make here. */
export function AutomationDialog({ opened, info, offline, busy, apply, chat, onOpenTab }: {
  opened: OpenedAutomation | null;
  info: Settings;
  offline: boolean;
  busy: boolean;
  apply: Apply;
  /** The chat on screen, which needs no button that opens it. */
  chat?: string;
  onOpenTab: (tab: string) => void;
}) {
  const [rule, setRule] = useState<Routine | null>(null);
  const [wait, setWait] = useState<Routine | null>(null);
  const [waitOpen, setWaitOpen] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const id = useId();
  const all = automationsIn(info);

  useEffect(() => {
    if (!opened) return;
    const { routine } = opened;
    setProblem(null);
    if (!routine) setDraft(blank());
    else if (waitEnd(routine.body.trigger) !== null) {
      setWait(routine);
      setWaitOpen(true);
    } else if (routine.body.trigger.on === "event") setRule(routine);
    else setDraft(draftOf(routine));
  }, [opened]);

  const trigger = rule?.body.trigger;
  const ruleOpen = !!rule && trigger?.on === "event";
  const saved = draft?.key ? all.find((r) => r.key === draft.key)?.body : undefined;
  const runOf = (key: string | null | undefined) => info.runs.find((r) => r.id === key);
  const waitChat = runOf(wait?.key)?.chat?.tab;
  const tie = saved?.trigger.on === "schedule" ? tieOf(saved, runOf(draft?.key)) : null;
  const usage = draft ? expectedUsage({ trigger: triggerOf(draft), prompt: draft.prompt.trim(), check: draft.check.trim() }, runOf(draft.key)?.tookMs) : null;

  async function save() {
    if (!draft) return;
    const trigger = triggerOf(draft);
    if (trigger.on === "once" && onceAt(trigger) <= Date.now()) return setProblem("That time has passed. Choose a later one.");
    const key = draft.key ?? freshKey(draft.title, new Set(all.map((i) => i.key)));
    const body: AutomationBody = {
      title: draft.title,
      prompt: draft.prompt,
      ...(draft.check.trim() && { check: draft.check }),
      trigger,
      // What it says depends on the kind of trigger, so one that changes starts over.
      conversation: saved?.trigger.on === trigger.on ? draft.conversation : "new",
      inbox: draft.inbox,
      alert: draft.alert,
      acts: draft.acts,
      harness: saved?.harness ?? null,
      model: saved?.model ?? null,
      effort: saved?.effort ?? null,
      enabled: trigger.on === "once" || !draft.paused,
    };
    await act({ op: "put", item: { kind: "automation", key, body } }, () => setDraft(null));
  }

  async function act(change: Change, close: () => void) {
    setProblem(null);
    const refused = await apply(change);
    if (refused === null) close();
    else setProblem(refused);
  }

  const awaited = (t: Trigger) => (t.on === "event" ? ruleInWords(info, t) : t.on === "schedule" ? describeSchedule(t.cron) : "");

  return (
    <>
      <Dialog
        open={waitOpen}
        onOpenChange={setWaitOpen}
        title={wait?.body.title}
        description={wait && <span className="mt-1.5 block">Until {momentWithin(waitEnd(wait.body.trigger)!, Date.now())} · {awaited(wait.body.trigger)}</span>}
        width={520}
        footer={
          <>
            <Button variant="danger-ghost" loading={busy} disabled={offline} onClick={() => void act({ op: "remove", kind: "automation", key: wait!.key }, () => setWaitOpen(false))}>Stop waiting</Button>
            {waitChat && waitChat !== chat && <Button onClick={() => { setWaitOpen(false); onOpenTab(waitChat); }}>Open chat</Button>}
          </>
        }
      >
        {wait && <HowItWorks body={wait.body} run={runOf(wait.key)} />}
        {wait?.body.acts !== undefined && (
          <p className="m-0 text-13 text-ink-2">{wait.body.acts ? "It does this without asking you." : "It asks you before it sends or changes anything."}</p>
        )}
        {problem && <Problem>{problem}</Problem>}
      </Dialog>

      <Dialog
        open={ruleOpen}
        onOpenChange={(open) => !open && setRule(null)}
        title={rule?.body.title}
        description={ruleOpen && <span className="mt-1.5 block">{ruleInWords(info, trigger)}</span>}
        width={520}
        footer={
          ruleOpen && (
            <>
              <Button variant="danger-ghost" disabled={offline || busy} onClick={() => void act({ op: "remove", kind: "automation", key: rule.key }, () => setRule(null))}>Remove</Button>
              <Button variant="ghost" onClick={() => setRule(null)}>Cancel</Button>
              <Button variant="primary" loading={busy} disabled={offline} onClick={() => void act({ op: "put", item: rule }, () => setRule(null))}>Save</Button>
            </>
          )
        }
      >
        {ruleOpen && (
          <>
            <HowItWorks body={rule.body} run={runOf(rule.key)} />
            <AlertField value={rule.body.alert} event checked={!!rule.body.check} onChange={alert => setRule({ ...rule, body: { ...rule.body, alert } })} />
            <div className="flex items-center justify-between gap-3 text-14">
              {rule.body.alert ? "Send other results to Inbox" : "Send results to Inbox"}
              <Toggle label="Send results to Inbox" on={sendsToInbox(rule.body)} disabled={offline || busy}
                onChange={inbox => setRule({ ...rule, body: { ...rule.body, inbox } })} />
            </div>
            {setOffByOthers(trigger) && (
              <div className="flex items-center justify-between gap-3 text-14">
                <span className="text-balance">{ASKS}</span>
                <Toggle label={ASKS} on={rule.body.acts === false} disabled={offline || busy}
                  onChange={on => setRule({ ...rule, body: { ...rule.body, acts: !on } })} />
              </div>
            )}
            {trigger.connection === "slack" && (
              <div className="flex items-center justify-between gap-3 text-14">
                Reply in Slack threads
                <Toggle label="Reply in Slack threads" on={trigger.reply !== "silent"} disabled={offline || busy}
                  onChange={on => setRule({ ...rule, body: { ...rule.body, trigger: { ...trigger, reply: on ? "thread" : "silent" } } })} />
              </div>
            )}
            {problem && <Problem>{problem}</Problem>}
          </>
        )}
      </Dialog>

      <Dialog
        open={draft !== null}
        onOpenChange={(open) => !open && setDraft(null)}
        title={draft?.key ? draft.title || "Routine" : "New routine"}
        width={520}
        footer={
          draft && (
            <>
              {draft.key && (
                <Button variant="danger-ghost" disabled={busy} onClick={() => void act({ op: "remove", kind: "automation", key: draft.key! }, () => setDraft(null))}>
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
              <Field label="Runs" required htmlFor={`${id}-frequency`} className={draft.frequency === "once" || draft.frequency === "week" ? "col-span-2" : undefined}>
                <Select<Frequency>
                  id={`${id}-frequency`}
                  label="Runs"
                  required
                  value={draft.frequency}
                  onChange={(frequency) => setDraft({ ...draft, frequency, ...(frequency === "once" && nextHour()) })}
                  options={[
                    { value: "once", label: "Once" },
                    { value: "day", label: "Every day" },
                    { value: "weekdays", label: "Weekdays" },
                    { value: "week", label: "Every week" },
                    { value: "hour", label: "Every hour" },
                    { value: "custom", label: "Custom (cron)" },
                  ]}
                />
              </Field>
              {draft.frequency === "once" && (
                <Field label="On" required htmlFor={`${id}-date`}>
                  <DatePicker id={`${id}-date`} value={draft.date} min={localTime(Date.now(), draft.timezone).slice(0, 10)} onChange={(date) => setDraft({ ...draft, date })} />
                </Field>
              )}
              {draft.frequency === "week" && (
                <Field label="On" required htmlFor={`${id}-weekday`}>
                  <Select id={`${id}-weekday`} label="On" required value={draft.weekday} onChange={(weekday) => setDraft({ ...draft, weekday })} options={WEEKDAYS.map((name, i) => ({ value: String(i), label: name }))} />
                </Field>
              )}
              {draft.frequency !== "hour" && draft.frequency !== "custom" && (
                <Field label="At" required htmlFor={`${id}-time`}>
                  <TimePicker id={`${id}-time`} value={draft.time} onChange={(time) => setDraft({ ...draft, time })} />
                </Field>
              )}
              {draft.frequency === "hour" && (
                <Field label="At minute" required htmlFor={`${id}-minute`}>
                  <Input id={`${id}-minute`} type="number" min={0} max={59} required value={draft.minute} onChange={(e) => setDraft({ ...draft, minute: e.target.value })} />
                </Field>
              )}
              {draft.frequency === "custom" && (
                <Field label="Cron" required htmlFor={`${id}-cron`}>
                  <Input id={`${id}-cron`} required value={draft.cron} placeholder="0 9 * * 1-5" autoCapitalize="off" autoCorrect="off" spellCheck={false} onChange={(e) => setDraft({ ...draft, cron: e.target.value })} />
                </Field>
              )}
            </div>
            <p className="m-0 -mt-2 text-12 text-ink-3">
              {draft.frequency === "custom" ? "Minute, hour, day of month, month, day of week. " : ""}Times are in {draft.timezone}.
              {usage && <span className="mt-1 block">{usage}{!draft.check.trim() && " Your bot can add a check, so that it runs only when there is something to do."}</span>}
            </p>
            <Field label="What it does" required={!draft.check.trim()} htmlFor={`${id}-prompt`}>
              <Textarea
                id={`${id}-prompt`}
                rows={5}
                required={!draft.check.trim()}
                value={draft.prompt}
                placeholder={draft.check.trim() ? "Leave this empty to post what the check finds." : "Summarize what came into my inbox overnight, and list what needs an answer today."}
                onChange={(e) => setDraft({ ...draft, prompt: e.target.value })}
              />
            </Field>
            {saved?.check && (
              <Field label="Check" htmlFor={`${id}-check`} hint={<AboutCheck prompt={draft.prompt.trim()} run={runOf(draft.key)} />}>
                <Textarea id={`${id}-check`} mono rows={6} maxLength={CHECK_LIMIT} autoCapitalize="off" autoCorrect="off" spellCheck={false} value={draft.check} onChange={(e) => setDraft({ ...draft, check: e.target.value })} />
              </Field>
            )}
            <AlertField value={draft.alert} once={draft.frequency === "once"} checked={!!draft.check.trim()} onChange={alert => setDraft({ ...draft, alert })} />
            <label className="flex cursor-pointer items-start gap-2.5 text-14 text-ink">
              <Checkbox className="mt-1 pointer-coarse:mt-px" checked={draft.inbox ?? !draft.alert} onChange={(e) => setDraft({ ...draft, inbox: e.target.checked })} />
              <span>{draft.alert ? "Send other results to Inbox" : "Send results to Inbox"}</span>
            </label>
            {saved?.acts !== undefined && (
              <label className="flex cursor-pointer items-start gap-2.5 text-14 text-ink">
                <Checkbox className="mt-1 pointer-coarse:mt-px" checked={!draft.acts} onChange={(e) => setDraft({ ...draft, acts: !e.target.checked })} />
                <span className="text-balance">{ASKS}</span>
              </label>
            )}
            {tie && draft.frequency !== "once" && (
              <label className="flex cursor-pointer items-start gap-2.5 text-14 text-ink">
                <Checkbox className="mt-1 pointer-coarse:mt-px" checked={draft.conversation !== "new"} onChange={(e) => setDraft({ ...draft, conversation: e.target.checked ? saved!.conversation : "new" })} />
                <span className="min-w-0 [overflow-wrap:anywhere]">{tie}</span>
              </label>
            )}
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

/** What a run is told to do, and the program that looks before it. */
function HowItWorks({ body, run }: { body: AutomationBody; run: AutomationRun | undefined }) {
  return (
    <div className="min-w-0">
      <h3 className="m-0 mb-2 text-13 font-medium">How it works</h3>
      {body.prompt && <p className="m-0 max-h-[42dvh] overflow-y-auto overscroll-contain rounded-field bg-subtle p-3 text-13 leading-relaxed whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]">{body.prompt}</p>}
      {body.check && (
        <>
          <pre tabIndex={0} aria-label="Check" className={cx("m-0 max-h-[30dvh] overflow-y-auto overscroll-contain rounded-field bg-subtle p-3 font-mono text-12 leading-relaxed whitespace-pre-wrap text-ink-2 outline-none [overflow-wrap:anywhere] focus-visible:shadow-focus", body.prompt && "mt-2")}>{body.check}</pre>
          <p className="m-0 mt-1.5 text-12 text-ink-3"><AboutCheck prompt={body.prompt} run={run} /></p>
        </>
      )}
    </div>
  );
}

function tieOf({ conversation }: AutomationBody, run: AutomationRun | undefined): string | null {
  if (conversation === "continue") return "Keep one conversation across runs, so each run remembers the last";
  return conversation === "linked" && run?.chat ? `Start each run from “${run.chat.title || "New session"}” and post the result there` : null;
}

function AboutCheck({ prompt, run }: { prompt: string; run: AutomationRun | undefined }) {
  const last = run?.check;
  const past = last && ago(last.at, Date.now());
  const when = past === "now" ? "just now" : `${past} ago`;
  return (
    <>
      This check runs first. {prompt ? "The bot acts only when it finds something." : "What it finds is the result."}
      {last && (last.error ? <span className="mt-1 block text-bad [overflow-wrap:anywhere]">It failed {when}. {last.error}</span> : ` It last ran ${when}.`)}
    </>
  );
}

/** The next full hour on this device. */
function nextHour(): Pick<Draft, "date" | "time" | "timezone"> {
  const at = new Date();
  at.setHours(at.getHours() + 1, 0, 0, 0);
  return { ...momentOf(at.getTime()), timezone: HERE };
}

function momentOf(at: number): Pick<Draft, "date" | "time"> {
  const local = localTime(at, HERE);
  return { date: local.slice(0, 10), time: local.slice(11, 16) };
}

function AlertField({ value, event, once, checked, onChange }: {
  value?: AlertRule;
  event?: boolean;
  once?: boolean;
  checked?: boolean;
  onChange: (value?: AlertRule) => void;
}) {
  const id = useId();
  return (
    <div className="grid gap-2">
      <Field label="Notify me when" htmlFor={id}>
        <Input
          id={id}
          maxLength={ALERT_LIMIT}
          value={value?.when ?? ""}
          placeholder={event ? "A customer asks to cancel" : "The item is back in stock"}
          onChange={e => onChange(e.target.value.trim() ? { when: e.target.value, repeat: value?.repeat ?? (event || checked ? "each" : "change") } : undefined)}
        />
      </Field>
      {value && !once && (
        <Select<AlertRule["repeat"]>
          label="Alert frequency"
          value={value.repeat}
          onChange={repeat => onChange({ ...value, repeat })}
          options={[
            ...(checked ? [] : [{ value: "change" as const, label: "When it becomes true" }]),
            { value: "each", label: checked ? "Every time its check finds it" : "Every matching " + (event ? "event" : "run") },
            { value: "once", label: "Only once" },
          ]}
        />
      )}
      <p className="m-0 text-12 leading-relaxed text-ink-3">
        {value ? "A match goes to Inbox and sends a push to subscribed devices. So does a run that needs you or fails." : "Optional. Leave blank to get a push only when a run needs you or fails."}
        {!once && value?.repeat === "change" && " The condition must clear before another alert."}
        {value && checked && " Its check does the looking. To have it look for something else, ask your bot."}
      </p>
    </div>
  );
}

function blank(): Draft {
  return { key: null, title: "", frequency: "day", date: "", time: "09:00", weekday: "1", minute: "0", cron: "0 9 * * *", timezone: HERE, prompt: "", check: "", conversation: "new", paused: false };
}

function draftOf(routine: Routine): Draft {
  const own = { ...blank(), key: routine.key, title: routine.body.title, prompt: routine.body.prompt, check: routine.body.check ?? "", conversation: routine.body.conversation, inbox: routine.body.inbox, alert: routine.body.alert, acts: routine.body.acts, paused: !routine.body.enabled };
  if (routine.body.trigger.on === "once") return { ...own, frequency: "once", ...momentOf(onceAt(routine.body.trigger)) };
  const trigger = routine.body.trigger as Schedule;
  const base = { ...own, cron: trigger.cron, timezone: trigger.timezone };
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

function triggerOf(draft: Draft): Exclude<Trigger, { on: "event" }> {
  if (draft.frequency === "once") return { on: "once", at: `${draft.date}T${draft.time}`, timezone: draft.timezone };
  return { on: "schedule", cron: cronOf(draft), timezone: draft.timezone };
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
