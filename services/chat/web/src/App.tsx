import { useEffect, useRef, useState } from "react";
import type { BotView, ServerFrame } from "../../src/clientwire";
import { ApiError, enroll, explain, me, signIn, signOut } from "./api";
import { Link, type LinkState } from "./socket";

type Auth = "checking" | "signed-out" | "signed-in";

export function App() {
  const [auth, setAuth] = useState<Auth>("checking");

  useEffect(() => {
    me().then(
      () => setAuth("signed-in"),
      (error) => setAuth(error instanceof ApiError && error.status === 401 ? "signed-out" : localStorage.getItem("signed-in") ? "signed-in" : "signed-out"),
    );
  }, []);

  useEffect(() => {
    if (auth === "signed-in") localStorage.setItem("signed-in", "1");
    if (auth === "signed-out") localStorage.removeItem("signed-in");
  }, [auth]);

  if (auth === "checking") return <div className="splash" aria-busy="true" />;
  if (auth === "signed-out") return <SignIn onSignedIn={() => setAuth("signed-in")} />;
  return <Home onSignedOut={() => setAuth("signed-out")} />;
}

function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [mode, setMode] = useState<"passkey" | "code">("passkey");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await work();
      onSignedIn();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="signin">
      <div className="signin-card">
        <img src="/icon-192.png" alt="" width={64} height={64} className="signin-icon" />
        <h1>Bots</h1>
        <p className="muted">Your bots, each on its own computer.</p>
        {mode === "passkey" ? (
          <>
            <button className="primary wide" disabled={busy} onClick={() => run(signIn)}>
              Sign in with passkey
            </button>
            <button className="link" onClick={() => setMode("code")}>
              First time on this device?
            </button>
          </>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              run(() => enroll(code));
            }}
          >
            <label htmlFor="code">Code from the gateway's admin page</label>
            <input id="code" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} placeholder="ABCD2345" required />
            <button className="primary wide" disabled={busy || code.trim().length < 8}>
              Set up a passkey
            </button>
            <button type="button" className="link" onClick={() => setMode("passkey")}>
              I already have a passkey here
            </button>
          </form>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </div>
    </main>
  );
}

function Home({ onSignedOut }: { onSignedOut: () => void }) {
  const [bots, setBots] = useState<BotView[] | null>(() => cached());
  const [link, setLink] = useState<LinkState>("connecting");
  const linkRef = useRef<Link | null>(null);

  useEffect(() => {
    const onFrame = (frame: ServerFrame) => {
      if (frame.t === "snapshot") {
        setBots(frame.bots);
        localStorage.setItem("bots", JSON.stringify(frame.bots));
      }
    };
    const l = new Link(onFrame, (state) => (state === "signed-out" ? onSignedOut() : setLink(state)), () => null);
    linkRef.current = l;
    l.start();
    return () => l.stop();
  }, [onSignedOut]);

  async function leave() {
    await signOut().catch(() => undefined);
    localStorage.removeItem("bots");
    onSignedOut();
  }

  return (
    <div className="home">
      <aside className="sidebar">
        <header className="sidebar-head">
          <h1>Bots</h1>
          <button className="quiet" onClick={leave}>
            Sign out
          </button>
        </header>
        {link === "offline" && <p className="banner">Offline. Showing what was loaded.</p>}
        <InstallHint />
        <nav aria-label="Bots">
          {bots === null ? (
            <p className="muted pad">Loading…</p>
          ) : bots.length === 0 ? (
            <p className="muted pad">No bots yet.</p>
          ) : (
            <ul className="bots">
              {bots.map((bot) => (
                <li key={bot.id}>
                  <button className="bot">
                    <span className="avatar" aria-hidden="true">
                      {bot.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="bot-name">{bot.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </nav>
      </aside>
      <main className="pane empty">
        <p className="muted">Choose a bot to chat with.</p>
      </main>
    </div>
  );
}

function cached(): BotView[] | null {
  try {
    return JSON.parse(localStorage.getItem("bots") ?? "null") as BotView[] | null;
  } catch {
    return null;
  }
}

/** On an iPhone the app must be on the Home Screen before it can notify. */
function InstallHint() {
  const [hidden, setHidden] = useState(() => localStorage.getItem("install-hint") === "hidden");
  const ios = /iPhone|iPad/.test(navigator.userAgent);
  const standalone = window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
  if (hidden || !ios || standalone) return null;
  return (
    <div className="banner hint">
      <span>Add Bots to your Home Screen: tap Share, then Add to Home Screen.</span>
      <button
        className="quiet"
        aria-label="Dismiss"
        onClick={() => {
          localStorage.setItem("install-hint", "hidden");
          setHidden(true);
        }}
      >
        ✕
      </button>
    </div>
  );
}
