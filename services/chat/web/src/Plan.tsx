import { CheckIcon, HardDriveIcon } from "@hugeicons/core-free-icons";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { type BotUse, EXTRA_HOUR_USD, EXTRA_MOST_USD, type ExtraHours, PLANS, PLUS_USD, type PlanView, type PolarPage, type SpaceUse } from "../../../gateway/src/meter";
import type { BotView } from "../../src/clientwire";
import { ApiError, billingLink, plan as readPlan, setExtraHours } from "./api";
import { botsLine, day, dollars, extraLine, hours, hoursLine, onLine, overLine, paceLine, partsLine, size, usedUp } from "./planText";
import { boughtPlus } from "./purchase";
import { seedOf } from "./botLook";
import { BotFace } from "./ui/avatar";
import { Button } from "./ui/button";
import { cx } from "./ui/cx";
import { Dialog } from "./ui/dialog";
import { Field } from "./ui/field";
import { Icon } from "./ui/icon";
import { InfoTip } from "./ui/infoTip";
import { BuckyMark } from "./ui/mark";
import { Group, GroupAction, List, Pill, Problem, Toggle } from "./ui/panel";
import { GhostRiverStone } from "./ui/riverStone";
import { Segments } from "./ui/segments";
import { Spinner } from "./ui/spinner";
import { TextAction } from "./ui/textAction";

function problemOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Could not reach the server. Check the connection and try again.";
}

const PLUS_HOURS = PLANS.plus.includedSeconds! / 3600;
const CONFIRM_MS = 2_000;
const SLOW_CONFIRM_MS = 30_000;
/** Polar's word of a payment normally comes within seconds of the buyer. */
const LATE_MS = 60_000;

/** The account's plan: its compute hours and how long they last, each bot's use, and the way to Polar.
 * The page is read again whenever its owner comes back to it, as from Polar's checkout in another window. */
export function Plan({ offline, bots }: { offline: boolean; bots: BotView[] }) {
  const [view, setView] = useState<PlanView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [leaving, setLeaving] = useState<PolarPage | null>(null);
  const [bought] = useState(() => boughtPlus(location.search));

  const reload = useCallback(async () => {
    try {
      setView(await readPlan());
      setProblem(null);
    } catch (error) {
      setProblem(problemOf(error));
    }
  }, []);

  useEffect(() => {
    void reload();
    const back = () => {
      if (document.visibilityState !== "visible") return;
      setLeaving(null);
      void reload();
    };
    const returns = [[document, "visibilitychange"], [window, "focus"], [window, "pageshow"]] as const;
    for (const [target, event] of returns) target.addEventListener(event, back);
    return () => {
      for (const [target, event] of returns) target.removeEventListener(event, back);
    };
  }, [reload]);

  async function go(what: PolarPage) {
    setLeaving(what);
    setProblem(null);
    try {
      location.assign((await billingLink(what)).url);
    } catch (error) {
      setProblem(problemOf(error));
      setLeaving(null);
    }
  }

  const polar = (what: PolarPage) => ({ disabled: offline || leaving !== null, onClick: () => void go(what) });
  return (
    <Group title="Plan" className="@container" action={view?.offers.manage && <GroupAction {...polar("manage")}>Manage</GroupAction>}>
      {problem && <Problem>{problem}</Problem>}
      {bought && <Bought done={view?.plan === "plus"} onWait={reload} />}
      {!view ? (
        !problem && <p role="status" className="shimmer m-0 w-fit text-13 text-ink-3">Loading plan</p>
      ) : (
        <List>
          <div className="flex items-center gap-2.5 px-4 py-3.5">
            <BuckyMark size={32} />
            <div className="min-w-0 flex-1">
              <p className="m-0 text-16 leading-5.5 font-semibold tracking-[-0.01em]">{view.name}</p>
              <p className="m-0 text-12 text-ink-3">{botsLine(view)}</p>
            </div>
            {view.endsAt !== null && <Pill tone="wash">Ends {day(view.endsAt)}</Pill>}
            {view.beta && <Pill tone="wash">Beta</Pill>}
          </div>
          <Hours view={view} />
          {view.extra && <Extra extra={view.extra} included={view.includedSeconds!} disabled={offline} onChanged={reload} />}
          {view.beta && (
            <Offer>
              Plus is free during the beta. When it ends, your account moves to Free: {PLANS.free.includedSeconds! / 3600} compute hours a month, {PLANS.free.running}&nbsp;bots running at once, and attachments up to 25&nbsp;MB. Your bots and their files stay.
            </Offer>
          )}
          {view.paymentDue && (
            <Offer action={<Button variant="primary" size="sm" loading={leaving === "manage"} {...polar("manage")}>Fix payment</Button>}>
              The last payment for Plus failed. Until it goes through, your bots run on Free’s hours.
            </Offer>
          )}
          {view.offers.plus && (
            <Offer action={<Button variant="primary" size="sm" loading={leaving === "plus"} {...polar("plus")}>Upgrade to Plus</Button>}>
              Plus has {PLUS_HOURS} compute hours a month, up to {PLANS.plus.bots} bots with {PLANS.plus.running} running at once, <span className="whitespace-nowrap">{size(PLANS.plus.spaceBytes!)}</span> of space, and attachments up to 1&nbsp;GB, for ${PLUS_USD} a month plus tax. More hours cost ${EXTRA_HOUR_USD.toFixed(2)} each, and only if you turn them on.
            </Offer>
          )}
          <Usage byBot={view.byBot} space={view.space} bots={bots} />
          {view.space && <Space space={view.space} />}
        </List>
      )}
    </Group>
  );
}

function Hours({ view }: { view: PlanView }) {
  const { includedSeconds: included, usedSeconds } = view;
  const used = included === null ? usedSeconds : Math.min(usedSeconds, included);
  const pace = paceLine(view);
  const goesOn = view.extra !== null && view.extra.limitUsd > 0 && !usedUp(view);
  return (
    <div className="px-4 py-3.5">
      <div className="flex items-center gap-1 text-13 font-medium text-ink-2">
        Compute hours
        <InfoTip label="How compute hours count">
          <p>All your bots share these hours. They go by what a bot’s computer uses while it is on: processor, memory and disk. Everyday work takes one to two for each hour, light work less, and big builds or video up to about six.</p>
          <p>A computer starts when you open a conversation, so replies come fast, or when a routine or trigger runs. It stays on while the bot works, up to a minute after an answer you still have open, and while a terminal or screen is open.</p>
          <p>Visits to a public preview count too. Each time a bot shares one, it closes after an hour of visits.</p>
          <p>Waiting in line, sleep, our updates and our own retries are free.</p>
        </InfoTip>
      </div>
      <p className="m-0 mt-0.5 text-20 leading-7 font-semibold tracking-[-0.015em]">
        {hours(used)}
        {included === null ? <span className="text-14 font-normal tracking-normal text-ink-3"> this month</span> : <span className="font-normal text-ink-3"> / {hours(included)}</span>}
      </p>
      {included !== null && (
        <>
          <div
            role="meter"
            aria-label="Compute hours used"
            aria-valuemin={0}
            aria-valuemax={included}
            aria-valuenow={used}
            aria-valuetext={`${hours(used)} of ${hours(included)}`}
            className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-subtle"
          >
            <div className={cx("h-full rounded-full", used / included >= 0.9 && !goesOn ? "bg-bad" : "bg-ink")} style={{ width: `${(used / included) * 100}%` }} />
          </div>
          <p className="m-0 mt-2.5 text-13 text-pretty text-ink-2">{hoursLine(view, Date.now())}</p>
          {pace && <p className="m-0 text-13 text-pretty text-ink-2">{pace}</p>}
        </>
      )}
    </div>
  );
}

const EXTRA_LIMITS = [5, 10, 20, 50, 100];

/** Hours past the plan's: a switch, and the limit a month its owner picks before the first can cost anything. */
function Extra({ extra, included, disabled, onChanged }: { extra: ExtraHours; included: number; disabled: boolean; onChanged: () => Promise<void> }) {
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState(10);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const on = extra.limitUsd > 0;

  function pick() {
    setPicked(on ? extra.limitUsd : 10);
    setProblem(null);
    setPicking(true);
  }

  async function limit(usd: number) {
    setBusy(true);
    setProblem(null);
    try {
      await setExtraHours(usd);
      await onChanged();
      setPicking(false);
    } catch (error) {
      setProblem(problemOf(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <div className="min-w-0 text-13 text-pretty text-ink-2">
        <p className="m-0 font-medium">Extra hours</p>
        <p className="m-0">
          {extraLine(extra)} {on && <TextAction label="Change limit" disabled={disabled || busy} onClick={pick} />}
        </p>
        {problem && !picking && <Problem>{problem}</Problem>}
      </div>
      <Toggle on={on} label="Extra hours" disabled={disabled || busy || (!on && extra.mostUsd === 0)} onChange={(next) => (next ? pick() : void limit(0))} />
      <Dialog
        open={picking}
        onOpenChange={setPicking}
        title="Extra hours"
        description={`$${EXTRA_HOUR_USD.toFixed(2)} an hour plus tax, after the ${included / 3600} your plan includes`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setPicking(false)}>Cancel</Button>
            <Button variant="primary" loading={busy} disabled={disabled || (on && picked === extra.limitUsd)} onClick={() => void limit(picked)}>
              {on ? "Change limit" : "Turn on"}
            </Button>
          </>
        }
      >
        <Field label="Monthly limit" hint={extra.mostUsd < EXTRA_MOST_USD.renewed ? `Up to $${EXTRA_MOST_USD.renewed} once you paid for a second month of Plus.` : undefined}>
          <span>
            <Segments label="Monthly limit" value={String(picked)} options={EXTRA_LIMITS.filter((usd) => usd <= extra.mostUsd).map((usd) => [String(usd), dollars(usd)])} onPick={(usd) => setPicked(Number(usd))} />
          </span>
        </Field>
        <p className="m-0 text-13 text-pretty text-ink-2">
          {dollars(picked)} is {picked / EXTRA_HOUR_USD} more hours. Your bots pause once they used them. You only pay for hours used, with your next bill, and can turn this off at any time.
        </p>
        {problem && <Problem>{problem}</Problem>}
      </Dialog>
    </div>
  );
}

/** What the bots' disks and the files in the chats take. */
function Space({ space }: { space: SpaceUse }) {
  const { bytes, includedBytes } = space;
  const over = overLine(space, Date.now());
  return (
    <div className="px-4 py-3 text-13">
      <div className="flex items-center justify-between gap-4">
        <span className="flex items-center gap-1 font-medium text-ink-2">
          Space
          <InfoTip label="What takes space">
            <p>The disks of your bots and the files in your chats. Files leave a chat after 30 days. Attachments over 25&nbsp;MB leave after 7.</p>
            <p>To make room, ask a bot to clean up its disk, or delete a bot you no longer need.</p>
          </InfoTip>
        </span>
        <span className="text-ink tabular-nums">{size(bytes)} <span className="text-ink-3">/ {size(includedBytes)}</span></span>
      </div>
      <div
        role="meter"
        aria-label="Space used"
        aria-valuemin={0}
        aria-valuemax={includedBytes}
        aria-valuenow={Math.min(bytes, includedBytes)}
        aria-valuetext={`${size(bytes)} of ${size(includedBytes)}`}
        className="mt-2 h-1 overflow-hidden rounded-full bg-subtle"
      >
        <div className="h-full rounded-full bg-ink" style={{ width: `${Math.min(1, bytes / includedBytes) * 100}%` }} />
      </div>
      {over && <p className="m-0 mt-2 text-balance text-ink-2">{over}</p>}
    </div>
  );
}

function Offer({ title, action, children }: { title?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3 @max-md:flex-col @max-md:items-start @max-md:gap-2.5">
      <div className="min-w-0 text-13 text-pretty text-ink-2">
        {title && <p className="m-0 font-medium">{title}</p>}
        <p className="m-0">{children}</p>
      </div>
      {action}
    </div>
  );
}

function Usage({ byBot, space, bots }: { byBot: PlanView["byBot"]; space: SpaceUse | null; bots: BotView[] }) {
  const used = byBot.filter((use) => use.seconds > 0).map((use) => ({ use, bot: bots.find((b) => b.id === use.bot) }));
  const deleted = used.filter(({ bot }) => !bot);
  const sum = (of: "seconds" | "onSeconds" | "cloudSeconds") => deleted.reduce((total, { use }) => total + use[of], 0);
  const stored = space?.seconds ?? 0;
  if (!used.length && !stored) return null;
  return (
    <ul aria-label="What used compute hours" className="m-0 grid list-none gap-3 px-4 py-3.5">
      {used.map(({ use, bot }) => bot && <Use key={bot.id} name={bot.name} use={use} mark={<BotFace seed={seedOf(bot)} image={bot.avatar} variant="icon" />} />)}
      {deleted.length > 0 && <Use name="Deleted bots" use={{ seconds: sum("seconds"), onSeconds: sum("onSeconds"), cloudSeconds: sum("cloudSeconds"), parts: null }} mark={<GhostRiverStone />} />}
      {stored > 0 && <Used name="Space past your plan" seconds={stored} mark={<Icon icon={HardDriveIcon} size={18} />} />}
    </ul>
  );
}

function Use({ name, use, mark }: { name: string; use: Omit<BotUse, "bot">; mark: ReactNode }) {
  const parts = partsLine(use);
  return (
    <Used name={name} seconds={use.seconds} mark={mark}>
      {onLine(use)}
      {parts && <span className="@max-md:block"> {parts}</span>}
    </Used>
  );
}

function Used({ name, seconds, mark, children }: { name: string; seconds: number; mark: ReactNode; children?: ReactNode }) {
  return (
    <li className="flex items-center gap-2.5">
      <span className="grid size-7 shrink-0 place-items-center text-ink-3 [&>img]:outline-none">{mark}</span>
      <div className="min-w-0 flex-1">
        <p className="m-0 truncate text-13 leading-4.5 text-ink">{name}</p>
        {children && <p className="m-0 text-12 leading-4 text-pretty text-ink-3 tabular-nums">{children}</p>}
      </div>
      <span className="shrink-0 text-13 text-ink tabular-nums">{hours(seconds)}</span>
    </li>
  );
}

/** Follows a payment until it counts. */
function Bought({ done, onWait }: { done: boolean; onWait: () => Promise<void> }) {
  const [late, setLate] = useState(false);

  useEffect(() => history.replaceState(history.state, "", location.pathname), []);

  useEffect(() => {
    if (done) return;
    const timer = window.setInterval(() => document.visibilityState === "visible" && void onWait(), late ? SLOW_CONFIRM_MS : CONFIRM_MS);
    const lateAt = window.setTimeout(() => setLate(true), LATE_MS);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(lateAt);
    };
  }, [done, late, onWait]);

  return (
    <p role="status" className={cx("m-0 mb-3 flex items-center gap-2 rounded-field px-3 py-2 text-13", done ? "bg-good-soft text-good-ink" : "bg-subtle text-ink-2")}>
      {done ? <Icon icon={CheckIcon} size={15} /> : <Spinner size={13} />}
      {done
        ? "You’re on Plus."
        : late ? "Polar has not confirmed the payment yet. This page updates as soon as it does." : "Waiting for Polar to confirm the payment…"}
    </p>
  );
}
