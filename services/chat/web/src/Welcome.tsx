import { useState } from "react";
import { ModelSignIns } from "./ModelSignIns";

/** A new account's first steps: a model sign-in for its bots to think with, then its first bot. */
export function Welcome({ offline, onMake }: { offline: boolean; onMake: () => void }) {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  return (
    <div className="welcome">
      <h2>Welcome to Bots</h2>
      <p className="muted">Each bot works on a computer of its own. Two steps to your first one.</p>
      <ol className="welcome-steps">
        <li className={signedIn ? "done" : undefined}>
          <ModelSignIns bot={null} offline={offline} title="1. Sign in to a model" onLogins={(count) => setSignedIn(count > 0)} />
          <p className="muted welcome-note">Use your own Claude or ChatGPT plan, or an API key. The gateway keeps it; no bot's computer ever holds it.</p>
        </li>
        <li>
          <div className="info-section-head">
            <h3>2. Make your first bot</h3>
          </div>
          <p className="muted welcome-note">Give it a name and say what it does. It is ready in about half a minute.</p>
          <button className={signedIn ? "primary" : "secondary"} disabled={offline} onClick={onMake}>
            New bot
          </button>
        </li>
      </ol>
    </div>
  );
}
