import { HistoryIcon, Notification01Icon } from "@hugeicons/core-free-icons";
import { useId, useState } from "react";
import { useSessionPages } from "./sessionPages";
import type { TabView } from "../../src/clientwire";
import type { Change, Item, Settings } from "../../src/config";
import type { Apply } from "./api";
import { ALERT_LIMIT, type AlertRule, type AutomationBody, type AutomationRun, describeRule, describeSchedule, localTime, onceAt, sendsToInbox, setOffByOthers, waitEnd } from "../../src/automations";
import { expectedUsage } from "../../src/usage";
import { CHECK_LIMIT } from "../../src/wire";
import { ago, comes } from "./ago";
import { AddButton, Button } from "./ui/button";
import { cx } from "./ui/cx";
import { DatePicker } from "./ui/date-picker";
import { Dialog } from "./ui/dialog";
import { Checkbox, Field, Input, Textarea } from "./ui/field";
import { tabName } from "./SessionMark";
import { Icon } from "./ui/icon";
import { Example, Group, List, Problem, Row, RowIcon, Toggle } from "./ui/panel";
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

type Routine = Extract<Item, { kind: "automation" }>;
type Trigger = AutomationBody["trigger"];
type Schedule = Extract<Trigger, { on: "schedule" }>;

const ASKS = "Ask before it sends or changes anything";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The bot's automations: what its chats wait for, routines that run on a schedule or once, and rules that someone else's
 * event sets off. The owner makes and edits routines here; the bot makes the others, and the owner ends them here. */
export function Automations({ bot, info, offline, busy, apply, onToggle, onOpenSession, onOpenTab, onSay }: {
  bot: string;
  info: Settings;
  offline: boolean;
  busy: boolean;
  apply: Apply;
  onToggle: (change: Change) => void;
  onOpenSession: (tab: TabView) => void;
  onOpenTab: (tab: string) => void;
  onSay: ((words: string) => void) | undefined;
}) {
  const [rule, setRule] = useState<Routine | null>(null);
  const [wait, setWait] = useState<Routine | null>(null);
  const [waitOpen, setWaitOpen] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const id = useId();
  const all = info.items.filter((i): i is Routine => i.kind === "automation");
  const waits = all.flatMap((r) => {
    const until = waitEnd(r.body.trigger);
    return until === null ? [] : [{ wait: r, until }];
  }).sort((a, b) => a.until - b.until);
  const automations = all.filter((r) => waitEnd(r.body.trigger) === null);
  const once = automations.flatMap((r) => (r.body.trigger.on === "once" ? [{ routine: r, at: onceAt(r.body.trigger) }] : [])).sort((a, b) => a.at - b.at);
  const scheduled = automations.filter((r) => r.body.trigger.on === "schedule");
  const rules = automations.filter((r) => r.body.trigger.on === "event");

  const trigger = rule?.body.trigger;
  const ruleOpen = !!rule && trigger?.on === "event";
  const saved = draft?.key ? automations.find((r) => r.key === draft.key)?.body : undefined;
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

  function edit(r: Routine) {
    setProblem(null);
    setDraft(draftOf(r));
  }

  const inWords = (t: Extract<Trigger, { on: "event" }>) => describeRule(t, info.connections?.find((c) => c.id === t.connection && c.address)?.label);
  const awaited = (t: Trigger) => (t.on === "event" ? inWords(t) : t.on === "schedule" ? describeSchedule(t.cron) : "");
  const toggle = (r: Routine, on: boolean) => onToggle({ op: "put", item: { kind: "automation", key: r.key, body: { ...r.body, enabled: on } } });

  return (
    <>
      {waits.length > 0 && (
        <Group title="Waiting" compact>
          <List>
            {waits.map(({ wait: r, until }) => (
              <Row
                key={r.key}
                lead={<RowIcon kind={r.body.trigger.on === "event" ? "trigger" : "routine"} />}
                title={r.body.title}
                {...detailOf(r, `Until ${comes(until, Date.now())} · ${awaited(r.body.trigger)}`, runOf(r.key))}
                onClick={() => {
                  setProblem(null);
                  setWait(r);
                  setWaitOpen(true);
                }}
              />
            ))}
          </List>
        </Group>
      )}
      <Group
        title="Routines"
        compact
        action={
          <AddButton
            size="sm"
            label="New routine"
            disabled={offline}
            onClick={() => {
              setProblem(null);
              setDraft(blank());
            }}
          />
        }
      >
        {once.length + scheduled.length === 0 ? (
          <Example say="Every weekday at 9, sum up what came into my inbox." onSay={onSay} />
        ) : (
          <List>
            {once.map(({ routine: r, at }) => (
              <Row key={r.key} lead={<RowIcon kind="routine" />} title={r.body.title} trail={<AlertIndicator rule={r.body.alert} />} detail={`Once · ${comes(at, Date.now())}`} onClick={() => edit(r)} disabled={offline} />
            ))}
            {scheduled.map((r) => {
              const trigger = r.body.trigger as Schedule;
              const schedule = describeSchedule(trigger.cron);
              return (
                <Row
                  key={r.key}
                  lead={<RowIcon kind="routine" />}
                  title={r.body.title}
                  trail={<AlertIndicator rule={r.body.alert} />}
                  {...detailOf(r, trigger.timezone === HERE ? schedule : `${schedule} · ${trigger.timezone}`, runOf(r.key))}
                  onClick={() => edit(r)}
                  disabled={offline}
                  actions={<Toggle on={r.body.enabled} label={`${r.body.title} runs`} disabled={offline || busy} onChange={(on) => toggle(r, on)} />}
                />
              );
            })}
          </List>
        )}
      </Group>
      <Group title="Triggers" compact>
        {rules.length ? (
          <List>
            {rules.map((r) => r.body.trigger.on === "event" && (
              <Row
                key={r.key}
                lead={<RowIcon kind="trigger" />}
                title={r.body.title}
                trail={<AlertIndicator rule={r.body.alert} />}
                {...detailOf(r, inWords(r.body.trigger), runOf(r.key))}
                onClick={() => {
                  setProblem(null);
                  setRule(r);
                }}
                actions={<Toggle on={r.body.enabled} label={`${r.body.title} runs`} disabled={offline || busy} onChange={(on) => toggle(r, on)} />}
              />
            ))}
          </List>
        ) : (
          <Example say="When someone opens a GitHub issue, sum it up in two sentences." onSay={onSay} />
        )}
      </Group>

      <RunHistory key={bot} bot={bot} latest={info.runs} onOpenSession={onOpenSession} offline={offline} />

      <Dialog
        open={waitOpen}
        onOpenChange={setWaitOpen}
        title={wait?.body.title}
        description={wait && <span className="mt-1.5 block">Until {comes(waitEnd(wait.body.trigger)!, Date.now())} · {awaited(wait.body.trigger)}</span>}
        width={520}
        footer={
          <>
            <Button variant="danger-ghost" className="mr-auto" loading={busy} disabled={offline} onClick={() => void act({ op: "remove", kind: "automation", key: wait!.key }, () => setWaitOpen(false))}>Stop waiting</Button>
            {waitChat && <Button onClick={() => { setWaitOpen(false); onOpenTab(waitChat); }}>Open chat</Button>}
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
        description={ruleOpen && <span className="mt-1.5 block">{inWords(trigger)}</span>}
        width={520}
        footer={
          ruleOpen && (
            <>
              <Button variant="danger-ghost" className="mr-auto" disabled={offline || busy} onClick={() => void act({ op: "remove", kind: "automation", key: rule.key }, () => setRule(null))}>Remove</Button>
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
                <Button variant="danger-ghost" className="mr-auto" disabled={busy} onClick={() => void act({ op: "remove", kind: "automation", key: draft.key! }, () => setDraft(null))}>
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

function detailOf({ body }: Routine, detail: string, run: AutomationRun | undefined): { detail: string; warn?: boolean } {
  return body.enabled && body.check && run?.check?.error ? { detail: `Check failed · ${detail}`, warn: true } : { detail };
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

function AlertIndicator({ rule }: { rule?: AlertRule }) {
  if (!rule) return null;
  return (
    <span className="flex text-ink-2" title={rule.when} role="img" aria-label={`Notify me when ${rule.when}`}>
      <Icon icon={Notification01Icon} size={16} />
    </span>
  );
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

function RunHistory({ bot, latest, offline, onOpenSession }: { bot: string; latest: Settings["runs"]; offline: boolean; onOpenSession: (tab: TabView) => void }) {
  const [open, setOpen] = useState(false);
  const { items, next, loading, more } = useSessionPages(bot, "runs", "", latest);
  if (!items?.length) return null;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="mt-4 flex min-h-6 cursor-pointer items-center gap-1 rounded-sm border-0 bg-transparent p-0.5 text-12 text-ink-3/80 hover:text-ink-2 focus-visible:shadow-focus">
        <Icon icon={HistoryIcon} size={14} />
        Run history
      </button>
      <Dialog open={open} onOpenChange={setOpen} title="Run history" width={480}>
        {open && (
          <div className="max-h-[65dvh] min-w-0 overflow-y-auto overscroll-contain">
            <ol className="m-0 list-none p-0">
              {items.map(({ tab }) => {
                const title = tabName(tab);
                const date = new Date(tab.lastActivityAt);
                return (
                  <li key={tab.id} className="border-0 border-t border-solid border-line first:border-t-0">
                    <button type="button" disabled={offline && tab.closedAt !== null} onClick={() => { setOpen(false); onOpenSession(tab); }}
                      className="flex w-full cursor-pointer items-center gap-3 rounded-sm border-0 bg-transparent px-2 py-2.5 text-left font-sans hover:bg-subtle disabled:opacity-50">
                      <span className="truncate text-14" title={title}>{title}</span>
                      <time dateTime={date.toISOString()} className="ml-auto shrink-0 text-12 whitespace-nowrap text-ink-3 tabular-nums">{date.toLocaleString()}</time>
                    </button>
                  </li>
                );
              })}
            </ol>
            {next && <Button className="mt-3" variant="ghost" loading={loading} onClick={more}>Show more</Button>}
          </div>
        )}
      </Dialog>
    </>
  );
}
