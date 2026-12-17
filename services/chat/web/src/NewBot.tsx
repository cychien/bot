import { useEffect, useState } from "react";
import type { MachineOption } from "../../../gateway/src/machine";
import { BOT_JOB_LIMIT, BOT_NAME_LIMIT } from "../../src/clientwire";
import { machineOptions } from "./api";

interface Props {
  offline: boolean;
  onBack: () => void;
  onMake: (name: string, job: string, provider: string | null) => Promise<string | null>;
}

/** What the form knows of the computers: still asking, the answer, or no answer (the Desk then decides on Create). */
type Computers = { kind: "loading" } | { kind: "known"; options: MachineOption[] } | { kind: "unknown" };

export function NewBot({ offline, onBack, onMake }: Props) {
  const [name, setName] = useState("");
  const [job, setJob] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [computers, setComputers] = useState<Computers>({ kind: "loading" });
  const [picked, setPicked] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    machineOptions()
      .then((options) => {
        if (!live) return;
        setComputers({ kind: "known", options });
        setPicked(options.find((o) => o.available)?.provider ?? null);
      })
      .catch(() => live && setComputers({ kind: "unknown" }));
    return () => {
      live = false;
    };
  }, []);

  const soldOut = computers.kind === "known" && !computers.options.some((o) => o.available);
  const blocked = computers.kind === "loading" || soldOut;

  return (
    <section className="new-bot" aria-label="New bot">
      <header className="chat-head">
        <button className="quiet back" onClick={onBack} aria-label="All bots">
          ‹
        </button>
        <div className="chat-title">
          <h2>New bot</h2>
        </div>
      </header>
      <form
        className="new-bot-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!name.trim() || busy || blocked) return;
          setBusy(true);
          setError(null);
          const refused = await onMake(name.trim(), job.trim(), picked);
          if (refused) {
            setError(refused);
            setBusy(false);
          }
        }}
      >
        <p className="muted">Each bot gets a computer of its own, which sleeps whenever the bot has nothing to do.</p>
        <label>
          Name
          <input value={name} maxLength={BOT_NAME_LIMIT} autoFocus placeholder="Garden site" onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          <span>
            What it does <span className="muted">(optional)</span>
          </span>
          <textarea
            value={job}
            maxLength={BOT_JOB_LIMIT}
            rows={5}
            placeholder="Keeps the garden site's copy fresh and answers questions about its code."
            onChange={(e) => setJob(e.target.value)}
          />
        </label>
        <fieldset className="computers">
          <legend>Computer</legend>
          {computers.kind === "loading" && <p className="muted">Checking which computers have room…</p>}
          {computers.kind === "unknown" && <p className="muted">Could not check which computers have room. Create tries the default one.</p>}
          {computers.kind === "known" &&
            computers.options.map((o) => (
              <label key={o.provider} className={`computer${o.available ? "" : " sold-out"}${picked === o.provider ? " picked" : ""}`}>
                <input type="radio" name="computer" value={o.provider} checked={picked === o.provider} disabled={!o.available} onChange={() => setPicked(o.provider)} />
                <span className="computer-text">
                  <span className="computer-name">
                    {o.name}
                    {!o.available && <span className="stock">Out of stock</span>}
                  </span>
                  <span className="muted">
                    {o.perAccount === 1 ? "One of your bots here runs at a time." : `Up to ${o.perAccount} of your bots here run at once.`} Any more wait
                    their turn.
                  </span>
                </span>
              </label>
            ))}
          {soldOut && <p className="muted">No computer has room for a new bot right now. Try again later.</p>}
        </fieldset>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="primary" disabled={!name.trim() || busy || offline || blocked}>
          {busy ? "Creating…" : offline ? "Offline" : soldOut ? "Out of stock" : "Create bot"}
        </button>
      </form>
    </section>
  );
}
