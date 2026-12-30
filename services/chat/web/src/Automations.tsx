import { HistoryIcon, Notification01Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";
import { useSessionPages } from "./sessionPages";
import type { TabView } from "../../src/clientwire";
import type { Change, Settings } from "../../src/config";
import type { Apply } from "./api";
import { type AlertRule, type AutomationRun, describeSchedule, onceAt, waitEnd } from "../../src/automations";
import { moment, momentWithin } from "./ago";
import { AutomationDialog, HERE, type OpenedAutomation, type Routine, type Schedule, automationsIn, ruleInWords } from "./AutomationDialog";
import { AddButton, Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { tabName } from "./SessionMark";
import { Icon } from "./ui/icon";
import { Example, Group, List, Row, RowIcon, Toggle } from "./ui/panel";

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
  const [opened, setOpened] = useState<OpenedAutomation | null>(null);
  const all = automationsIn(info);
  const waits = all.flatMap((r) => {
    const until = waitEnd(r.body.trigger);
    return until === null ? [] : [{ wait: r, until }];
  }).sort((a, b) => a.until - b.until);
  const automations = all.filter((r) => waitEnd(r.body.trigger) === null);
  const once = automations.flatMap((r) => (r.body.trigger.on === "once" ? [{ routine: r, at: onceAt(r.body.trigger) }] : [])).sort((a, b) => a.at - b.at);
  const scheduled = automations.filter((r) => r.body.trigger.on === "schedule");
  const rules = automations.filter((r) => r.body.trigger.on === "event");

  const runOf = (key: string) => info.runs.find((r) => r.id === key);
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
                {...detailOf(r, `Until ${momentWithin(until, Date.now())}`, runOf(r.key))}
                onClick={() => setOpened({ routine: r })}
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
            onClick={() => setOpened({ routine: null })}
          />
        }
      >
        {once.length + scheduled.length === 0 ? (
          <Example say="Every weekday at 9, sum up what came into my inbox." onSay={onSay} />
        ) : (
          <List>
            {once.map(({ routine: r, at }) => (
              <Row key={r.key} lead={<RowIcon kind="routine" />} title={r.body.title} trail={<AlertIndicator rule={r.body.alert} />} detail={`Once · ${moment(at, Date.now())}`} onClick={() => setOpened({ routine: r })} disabled={offline} />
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
                  onClick={() => setOpened({ routine: r })}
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
                {...detailOf(r, ruleInWords(info, r.body.trigger), runOf(r.key))}
                onClick={() => setOpened({ routine: r })}
                actions={<Toggle on={r.body.enabled} label={`${r.body.title} runs`} disabled={offline || busy} onChange={(on) => toggle(r, on)} />}
              />
            ))}
          </List>
        ) : (
          <Example say="When someone opens a GitHub issue, sum it up in two sentences." onSay={onSay} />
        )}
      </Group>

      <RunHistory key={bot} bot={bot} latest={info.runs} onOpenSession={onOpenSession} offline={offline} />

      <AutomationDialog opened={opened} info={info} offline={offline} busy={busy} apply={apply} onOpenTab={onOpenTab} />
    </>
  );
}

function detailOf({ body }: Routine, detail: string, run: AutomationRun | undefined): { detail: string; warn?: boolean } {
  return body.enabled && body.check && run?.check?.error ? { detail: `Check failed · ${detail}`, warn: true } : { detail };
}

function AlertIndicator({ rule }: { rule?: AlertRule }) {
  if (!rule) return null;
  return (
    <span className="flex text-ink-2" title={rule.when} role="img" aria-label={`Notify me when ${rule.when}`}>
      <Icon icon={Notification01Icon} size={16} />
    </span>
  );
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
                return (
                  <li key={tab.id} className="border-0 border-t border-solid border-line first:border-t-0">
                    <button type="button" disabled={offline && tab.closedAt !== null} onClick={() => { setOpen(false); onOpenSession(tab); }}
                      className="flex w-full cursor-pointer items-center gap-3 rounded-sm border-0 bg-transparent px-2 py-2.5 text-left font-sans hover:bg-subtle disabled:opacity-50">
                      <span className="truncate text-14" title={title}>{title}</span>
                      <time dateTime={new Date(tab.lastActivityAt).toISOString()} className="ml-auto shrink-0 text-12 whitespace-nowrap text-ink-3 tabular-nums">{moment(tab.lastActivityAt, Date.now())}</time>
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
