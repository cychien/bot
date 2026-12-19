import { useEffect, useRef, useState } from "react";
import type { PlanView } from "../../../gateway/src/meter";
import { activeTime } from "./activeTime";
import { ApiError, billingLink, plan as readPlan, setCap } from "./api";

function problemOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Could not reach the server. Check the connection and try again.";
}

const usd = (value: number) => (Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`);
const day = (at: number) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** Each bot's active hours, with the bots since deleted together. */
function shares(all: PlanView["byBot"], botName: (id: string) => string | null): string {
  const byBot = all.filter((b) => b.seconds > 0);
  const named = byBot.flatMap((b) => {
    const name = botName(b.bot);
    return name ? [`${name} ${activeTime(b.seconds)}`] : [];
  });
  const gone = byBot.filter((b) => !botName(b.bot)).reduce((sum, b) => sum + b.seconds, 0);
  return [...named, ...(gone > 0 ? [`Deleted bots ${activeTime(gone)}`] : [])].join(" · ");
}

/** The account's plan in Shared settings: this period's active hours, each bot's share, the cap for Plus's extra hours,
 * and Polar's checkout or portal. Polar sets the plan by webhook, so the section reads it again when the page returns. */
export function Plan({ offline, botName }: { offline: boolean; botName: (id: string) => string | null }) {
  const [view, setView] = useState<PlanView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cap, setCapText] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);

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

  useEffect(() => {
    if (cap !== null) dialog.current?.showModal();
    else dialog.current?.close();
  }, [cap !== null]);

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
    <section className="info-section">
      <div className="info-section-head">
        <h3>Plan</h3>
        {manage && (
          <button className="quiet small-link" disabled={offline || busy} onClick={() => void openBilling()}>
            Manage
          </button>
        )}
      </div>
      {problem && cap === null && (
        <p className="error" role="alert">
          {problem}
        </p>
      )}
      {!view ? (
        !problem && <p className="muted info-empty">Loading…</p>
      ) : (
        <div className="info-card plan">
          <p className="info-name">{view.name}</p>
          {included === null ? (
            <p className="library-detail">Unmetered. {activeTime(view.usedSeconds)} active this month.</p>
          ) : (
            <>
              <div className={`plan-meter${share >= 0.9 ? " full" : ""}`} role="meter" aria-label="Active time used" aria-valuemin={0} aria-valuemax={included} aria-valuenow={Math.min(view.usedSeconds, included)} aria-valuetext={`${activeTime(view.usedSeconds)} of ${activeTime(included)}`}>
                <span style={{ width: `${share * 100}%` }} />
              </div>
              <p className="library-detail">
                {activeTime(view.usedSeconds)} of {activeTime(included)} used · {view.plan === "plus" ? "renews" : "resets"} {day(view.periodEnd)}
              </p>
              {view.overageUsd > 0 && <p className="library-detail">{usd(view.overageUsd)} in extra hours so far</p>}
            </>
          )}
          {view.byBot.some((b) => b.seconds > 0) && <p className="library-detail">{shares(view.byBot, botName)}</p>}
          <p className="library-detail">Active time counts tasks, background work and open terminals. Reading chats, drafting messages and idle time are free.</p>
          {view.plan === "plus" && (
            <div className="plan-row">
              <span className="library-detail">
                {view.capUsd === null
                  ? `No cap for extra hours, so bots pause at ${(included ?? 0) / 3600} hours.`
                  : `Extra hours up to ${usd(view.capUsd)} a month, at ${usd(view.overageUsdPerHour ?? 0)} an hour.`}
              </span>
              <button className="quiet small-link" disabled={offline} onClick={() => setCapText(view.capUsd === null ? "" : String(view.capUsd))}>
                {view.capUsd === null ? "Set cap" : "Change"}
              </button>
            </div>
          )}
          {view.plan === "free" && view.billing && (
            <div className="plan-upgrade">
              <p className="library-detail">Plus holds 15 bots and 150 active hours a month, with extra hours up to a cap you set.</p>
              <button className="primary small" disabled={offline || busy} onClick={() => void openBilling()}>
                Upgrade to Plus
              </button>
            </div>
          )}
        </div>
      )}
      <dialog ref={dialog} className="confirm" aria-labelledby="plan-cap-title" onClose={() => setCapText(null)}>
        {cap !== null && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) void saveCap();
            }}
          >
            <h3 id="plan-cap-title">Cap for extra hours</h3>
            <p className="muted">
              Past {(included ?? 0) / 3600} hours, each active hour costs {usd(view?.overageUsdPerHour ?? 0)}. Bots pause when this month's extra hours reach the cap. Leave it empty for none.
            </p>
            <label className="field-label">
              Monthly cap in dollars
              <input className="field" inputMode="decimal" value={cap} placeholder="5" autoFocus onChange={(e) => setCapText(e.target.value)} />
            </label>
            {problem && (
              <p className="error" role="alert">
                {problem}
              </p>
            )}
            <div className="confirm-actions">
              <button type="button" className="quiet" onClick={() => setCapText(null)}>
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
