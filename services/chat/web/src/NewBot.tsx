import { useState } from "react";
import { BOT_JOB_LIMIT, BOT_NAME_LIMIT } from "../../src/clientwire";

interface Props {
  offline: boolean;
  onBack: () => void;
  onMake: (name: string, job: string) => Promise<string | null>;
}

export function NewBot({ offline, onBack, onMake }: Props) {
  const [name, setName] = useState("");
  const [job, setJob] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
          if (!name.trim() || busy) return;
          setBusy(true);
          setError(null);
          const refused = await onMake(name.trim(), job.trim());
          if (refused) {
            setError(refused);
            setBusy(false);
          }
        }}
      >
        <p className="muted">Each bot gets a computer of its own, with every skill installed. It is ready in about half a minute.</p>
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
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="primary" disabled={!name.trim() || busy || offline}>
          {busy ? "Creating…" : offline ? "Offline" : "Create bot"}
        </button>
      </form>
    </section>
  );
}
