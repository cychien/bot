import { useEffect, useId, useState } from "react";
import type { PlanView } from "../../../gateway/src/meter";
import type { BotView } from "../../src/clientwire";
import { activeTime } from "./activeTime";
import { ApiError, billingLink, plan as readPlan, setCap } from "./api";
import { BotFace } from "./ui/avatar";
import { Button } from "./ui/button";
import { cx } from "./ui/cx";
import { Dialog } from "./ui/dialog";
import { Field, Input } from "./ui/field";
import { BuckyMark } from "./ui/mark";
import { Group, GroupAction, Hint, List, Pill, Problem, RowButton } from "./ui/panel";
import { GhostRiverStone } from "./ui/riverStone";

function problemOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Could not reach the server. Check the connection and try again.";
}

const usd = (value: number) => (Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`);
const day = (at: number) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });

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

/** The account's plan: this period's compute hours, each bot's share, the cap for Plus's extra hours,
 * and Polar's checkout or portal. Polar sets the plan by webhook, so the section reads it again when the page returns. */
export function Plan({ offline, bots }: { offline: boolean; bots: BotView[] }) {
  const [view, setView] = useState<PlanView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cap, setCapText] = useState<string | null>(null);
  const id = useId();

  async function reload() {
    try {
      setView(await readPlan());
      setProblem(null);
    } catch (error) {
      setProblem(problemOf(error));
    }
  }

  useEffect(() => {
    void reload();
    const back = () => document.visibilityState === "visible" && void reload();
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
  }, []);

  async function openBilling() {
    setBusy(true);
    setProblem(null);
    try {
      location.assign((await billingLink()).url);
    } catch (error) {
      setProblem(problemOf(error));
      setBusy(false);
    }
  }

  async function saveCap() {
    const text = (cap ?? "").trim().replace(/^\$/, "");
    const value = text === "" ? null : Number(text);
    if (value !== null && !Number.isFinite(value)) return setProblem("Type an amount in dollars, like 5.");
    setBusy(true);
    setProblem(null);
    try {
      setView(await setCap(value));
      setCapText(null);
    } catch (error) {
      setProblem(problemOf(error));
    } finally {
      setBusy(false);
    }
  }

  const manage = view?.billing && view.plan === "plus";
  const included = view?.includedSeconds ?? null;
  const share = view && included ? Math.min(1, view.usedSeconds / included) : 0;
  return (
    <Group title="Plan" className="@container" action={manage && (
      <GroupAction disabled={offline || busy} onClick={() => void openBilling()}>Manage</GroupAction>
    )}>
      {problem && cap === null && <Problem>{problem}</Problem>}
      {!view ? (
        !problem && <p role="status" className="shimmer m-0 w-fit text-13 text-ink-3">Loading plan</p>
      ) : (
        <>
          <List>
            <div className="px-4 py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <div className="flex items-center gap-2.5">
                  <BuckyMark size={32} />
                  <div className="flex items-center gap-2.5 @max-[340px]:flex-col @max-[340px]:items-start @max-[340px]:gap-0.5">
                    <span className="text-16 font-semibold tracking-[-0.01em]">{view.name}</span>
                    {included === null && <Pill tone="wash">Unmetered</Pill>}
                  </div>
                </div>
                <div className="text-right">
                  <p className="m-0 text-14 font-medium">
                    {activeTime(view.usedSeconds)}
                    {included !== null && <span className="font-normal text-ink-3"> of {activeTime(included)}</span>}
                  </p>
                  <p className="m-0 text-12 text-ink-3">
                    {included === null ? "Compute time this month" : `${view.plan === "plus" ? "Renews" : "Resets"} ${day(view.periodEnd)}`}
                  </p>
                </div>
              </div>
              {included !== null && (
                <div
                  role="meter"
                  aria-label="Compute hours used"
                  aria-valuemin={0}
                  aria-valuemax={included}
                  aria-valuenow={Math.min(view.usedSeconds, included)}
                  aria-valuetext={`${activeTime(view.usedSeconds)} of ${activeTime(included)}`}
                  className="mt-3 h-1.5 overflow-hidden rounded-full bg-subtle"
                >
                  <div className={cx("h-full rounded-full", share >= 0.9 ? "bg-bad" : "bg-ink")} style={{ width: `${share * 100}%` }} />
                </div>
              )}
              {view.overageUsd > 0 && <Hint>{usd(view.overageUsd)} in extra hours so far</Hint>}
            </div>
            <Usage byBot={view.byBot} bots={bots} />
            {view.plan === "plus" && (
              <div className="flex items-center justify-between gap-3 py-2.5 pr-2 pl-4 text-13 text-ink-2">
                <span>
                  {view.capUsd === null
                    ? `No cap for extra hours, so bots pause at ${(included ?? 0) / 3600} hours.`
                    : `Extra hours up to ${usd(view.capUsd)} a month, at ${usd(view.overageUsdPerHour ?? 0)} an hour.`}
                </span>
                <RowButton disabled={offline || busy} onClick={() => setCapText(view.capUsd === null ? "" : String(view.capUsd))}>
                  {view.capUsd === null ? "Set cap" : "Change"}
                </RowButton>
              </div>
            )}
            {view.plan === "free" && view.billing && (
              <div className="flex items-center justify-between gap-3 px-4 py-3 max-sm:flex-col max-sm:items-start">
                <p className="m-0 text-13 text-ink-2">Plus holds 15 bots and 150 compute hours a month, with extra hours up to a cap you set.</p>
                <Button variant="primary" size="sm" disabled={offline} loading={busy} onClick={() => void openBilling()}>
                  Upgrade to Plus
                </Button>
              </div>
            )}
          </List>
          <Hint>Compute hours count while a bot’s computer is on. It starts when you open a conversation, so replies come fast, or when a routine or trigger runs. It stays on while the bot works, and up to a minute after a reply while you stay. Open terminals and screens keep it on.</Hint>
        </>
      )}
      <Dialog
        open={cap !== null}
        onOpenChange={(open) => !open && !busy && setCapText(null)}
        title="Cap for extra hours"
        description={`Past ${(included ?? 0) / 3600} hours, each extra hour costs ${usd(view?.overageUsdPerHour ?? 0)}. Bots pause when this month’s extra hours reach the cap. Leave it empty for none.`}
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={() => setCapText(null)}>Cancel</Button>
            <Button variant="primary" type="submit" form={id} loading={busy} disabled={offline}>Save</Button>
          </>
        }
      >
        <form id={id} onSubmit={(e) => {
          e.preventDefault();
          if (!busy && !offline) void saveCap();
        }}>
          <Field label="Monthly cap in dollars" htmlFor={`${id}-cap`} error={problem}>
            <Input id={`${id}-cap`} inputMode="decimal" value={cap ?? ""} placeholder="5" autoFocus onChange={(e) => setCapText(e.target.value)} />
          </Field>
        </form>
      </Dialog>
    </Group>
  );
}
