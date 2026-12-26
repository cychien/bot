import { CheckIcon } from "@hugeicons/core-free-icons";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { PACK_SECONDS, PACK_USD, PLANS, PLUS_USD, type PlanView, type PolarPage } from "../../../gateway/src/meter";
import type { BotView } from "../../src/clientwire";
import { activeTime } from "./activeTime";
import { ApiError, billingLink, plan as readPlan } from "./api";
import { day, hours, hoursLine, paceLine, usedUp } from "./planText";
import { counted, purchaseIn } from "./purchase";
import { BotFace } from "./ui/avatar";
import { Button } from "./ui/button";
import { cx } from "./ui/cx";
import { Icon } from "./ui/icon";
import { InfoTip } from "./ui/infoTip";
import { BuckyMark } from "./ui/mark";
import { Group, GroupAction, List, Pill, Problem } from "./ui/panel";
import { GhostRiverStone } from "./ui/riverStone";
import { Spinner } from "./ui/spinner";

function problemOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Could not reach the server. Check the connection and try again.";
}

const PACK = `${PACK_SECONDS / 3600} hours`;
const PLUS_HOURS = PLANS.plus.includedSeconds! / 3600;
const CONFIRM_MS = 2_000;
const SLOW_CONFIRM_MS = 30_000;
/** Polar's word of a payment normally comes within seconds of the buyer. */
const LATE_MS = 60_000;

/** The account's plan: its compute hours and how long they last, add-on hours, each bot's use, and the way to Polar.
 * The page is read again whenever its owner comes back to it, as from Polar's checkout in another window. */
export function Plan({ offline, bots }: { offline: boolean; bots: BotView[] }) {
  const [view, setView] = useState<PlanView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [leaving, setLeaving] = useState<PolarPage | null>(null);
  const [bought] = useState(() => purchaseIn(location.search));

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
      {bought && <Bought bought={bought} done={view !== null && counted(view, bought)} onWait={reload} />}
      {!view ? (
        !problem && <p role="status" className="shimmer m-0 w-fit text-13 text-ink-3">Loading plan</p>
      ) : (
        <List>
          <div className="flex items-center gap-2.5 px-4 py-3.5">
            <BuckyMark size={32} />
            <div className="min-w-0 flex-1">
              <p className="m-0 text-16 leading-5.5 font-semibold tracking-[-0.01em]">{view.name}</p>
              <p className="m-0 text-12 text-ink-3">{view.running === null ? "Unlimited bots" : `Unlimited bots, ${view.running} running at once`}</p>
            </div>
            {view.endsAt !== null && <Pill tone="wash">Ends {day(view.endsAt)}</Pill>}
            {view.beta && <Pill tone="wash">Beta</Pill>}
          </div>
          <Hours view={view} />
          {view.beta && (
            <Offer>
              Plus is free during the beta. When it ends, your account moves to Free: {PLANS.free.includedSeconds! / 3600} compute hours a month and {PLANS.free.running} bots running at once. Your bots and their files stay.
            </Offer>
          )}
          {view.paymentDue && (
            <Offer action={<Button variant="primary" size="sm" loading={leaving === "manage"} {...polar("manage")}>Fix payment</Button>}>
              The last payment for Plus failed. Until it goes through, your bots run on Free’s hours.
            </Offer>
          )}
          {(view.addOnSeconds > 0 || view.offers.hours) && (
            <Offer
              title="Add-on hours"
              action={view.offers.hours && <Button variant={usedUp(view) ? "primary" : "secondary"} size="sm" loading={leaving === "hours"} {...polar("hours")}>Add {PACK}</Button>}
            >
              {view.addOnSeconds > 0 && <><span className="font-medium text-ink">{hours(view.addOnSeconds)} left.</span> </>}
              They count once the hours above are used, and carry over.{view.offers.hours && ` ${PACK} are $${PACK_USD} plus tax.`}
            </Offer>
          )}
          {view.offers.plus && (
            <Offer action={<Button variant="primary" size="sm" loading={leaving === "plus"} {...polar("plus")}>Upgrade to Plus</Button>}>
              Plus has {PLUS_HOURS} compute hours a month and {PLANS.plus.running} bots running at once, for ${PLUS_USD} a month plus tax.
            </Offer>
          )}
          <Usage byBot={view.byBot} bots={bots} />
        </List>
      )}
    </Group>
  );
}

function Hours({ view }: { view: PlanView }) {
  const { includedSeconds: included, usedSeconds } = view;
  const used = included === null ? usedSeconds : Math.min(usedSeconds, included);
  const pace = paceLine(view);
  return (
    <div className="px-4 py-3.5">
      <div className="flex items-center gap-1 text-13 font-medium text-ink-2">
        Compute hours
        <InfoTip label="How compute hours count">
          <p>All your bots share these hours. A bot uses them while its computer is on, counted by the second, so two at once use two.</p>
          <p>It starts when you open a conversation, so replies come fast, or when a routine or trigger runs. It stays on while the bot works, up to a minute after an answer you still have open, and while a terminal or screen is open.</p>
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
            <div className={cx("h-full rounded-full", used / included >= 0.9 && view.addOnSeconds === 0 ? "bg-bad" : "bg-ink")} style={{ width: `${(used / included) * 100}%` }} />
          </div>
          <p className="m-0 mt-2.5 text-13 text-pretty text-ink-2">
            {hoursLine(view, Date.now())}
            {pace && ` ${pace}`}
          </p>
        </>
      )}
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

function Usage({ byBot, bots }: { byBot: PlanView["byBot"]; bots: BotView[] }) {
  const shares: { bot: BotView | null; seconds: number }[] = [];
  let deleted = 0;
  for (const { bot: id, seconds } of byBot) {
    if (seconds <= 0) continue;
    const bot = bots.find((b) => b.id === id);
    if (bot) shares.push({ bot, seconds });
    else deleted += seconds;
  }
  if (deleted) shares.push({ bot: null, seconds: deleted });
  if (!shares.length) return null;

  return (
    <ul aria-label="Compute time by bot" className="m-0 flex list-none flex-wrap gap-x-4 gap-y-2 px-4 py-3 @max-lg:flex-col">
      {shares.map(({ bot, seconds }) => (
        <li key={bot?.id ?? ""} className="flex min-w-0 items-center gap-1.5 text-13">
          <span className="grid size-5 shrink-0 place-items-center rounded-sm text-ink-3 [&>img]:outline-none">
            {bot ? <BotFace seed={bot.avatarSeed} image={bot.avatar} variant="icon" /> : <GhostRiverStone />}
          </span>
          <span className="truncate text-ink-2 @max-lg:mr-auto">{bot?.name ?? "Deleted bots"}</span>
          <Pill>{activeTime(seconds)}</Pill>
        </li>
      ))}
    </ul>
  );
}

/** Follows a payment until it counts. */
function Bought({ bought, done, onWait }: { bought: NonNullable<ReturnType<typeof purchaseIn>>; done: boolean; onWait: () => Promise<void> }) {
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
        ? bought.what === "plus" ? "You’re on Plus." : `${PACK} added.`
        : late ? "Polar has not confirmed the payment yet. This page updates as soon as it does." : "Waiting for Polar to confirm the payment…"}
    </p>
  );
}
