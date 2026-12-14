import { useEffect, useReducer, useRef, useState } from "react";
import type { MessageView } from "../../src/clientwire";
import { ApiError, enroll, explain, me, signIn, signOut } from "./api";
import { clear, load, save } from "./cache";
import { Chat } from "./Chat";
import { Link, type LinkState } from "./socket";
import { EMPTY, liveTurn, reduce } from "./store";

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
  const [state, dispatch] = useReducer(reduce, EMPTY);
  const [loaded, setLoaded] = useState(false);
  const [link, setLink] = useState<LinkState>("connecting");
  const [selected, setSelected] = useState<string | null>(() => botInPath());
  const linkRef = useRef<Link | null>(null);
  const seq = useRef<number | null>(null);
  seq.current = state.seq;

  useEffect(() => {
    load().then((cached) => {
      if (cached) dispatch({ kind: "restore", state: cached });
      setLoaded(true);
    });
  }, []);

  useEffect(() => {
    if (loaded) save(state);
  }, [state, loaded]);

  useEffect(() => {
    if (!loaded) return;
    const l = new Link(
      (frame) => dispatch({ kind: "frame", frame }),
      (s) => (s === "signed-out" ? onSignedOut() : setLink(s)),
      () => seq.current,
    );
    linkRef.current = l;
    l.start();
    return () => l.stop();
  }, [loaded, onSignedOut]);

  useEffect(() => {
    const onPop = () => setSelected(botInPath());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  function open(bot: string | null) {
    history.pushState(null, "", bot ? `/bots/${encodeURIComponent(bot)}` : "/");
    setSelected(bot);
  }

  function send(bot: string, text: string, clientId: string = crypto.randomUUID()) {
    dispatch({ kind: "pending", pending: { clientId, bot, text, at: Date.now(), failed: null } });
    if (!linkRef.current?.send({ t: "send", bot, clientId, text })) {
      dispatch({ kind: "frame", frame: { t: "refused", clientId, reason: "Not sent: offline." } });
    }
  }

  async function older(bot: string) {
    const first = state.messages[bot]?.[0];
    const res = await fetch(`/v1/client/bots/${encodeURIComponent(bot)}/messages?limit=50${first ? `&before=${first.id}` : ""}`, { credentials: "same-origin" });
    if (!res.ok) return;
    const { messages } = (await res.json()) as { messages: MessageView[] };
    dispatch({ kind: "older", bot, messages, complete: messages.length < 50 });
  }

  async function leave() {
    await signOut().catch(() => undefined);
    await clear();
    onSignedOut();
  }

  const bot = state.bots.find((b) => b.id === selected) ?? null;

  return (
    <div className={`home${bot ? " has-chat" : ""}`}>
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
          {!loaded || (state.seq === null && state.bots.length === 0) ? (
            <p className="muted pad">Loading…</p>
          ) : state.bots.length === 0 ? (
            <p className="muted pad">No bots yet.</p>
          ) : (
            <ul className="bots">
              {state.bots.map((b) => {
                const last = state.messages[b.id]?.at(-1);
                const working = liveTurn(state, b.id) !== null;
                return (
                  <li key={b.id}>
                    <button className={`bot-link${b.id === selected ? " selected" : ""}`} onClick={() => open(b.id)} aria-current={b.id === selected ? "page" : undefined}>
                      <span className="avatar" aria-hidden="true">
                        {b.name.slice(0, 1).toUpperCase()}
                      </span>
                      <span className="bot-text">
                        <span className="bot-name">{b.name}</span>
                        <span className="bot-last">{working ? "Working…" : preview(last)}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </nav>
      </aside>
      <main className={`pane${bot ? "" : " empty"}`}>
        {bot ? (
          <Chat
            key={bot.id}
            bot={bot}
            messages={state.messages[bot.id] ?? []}
            pending={state.pending.filter((p) => p.bot === bot.id)}
            live={liveTurn(state, bot.id)}
            link={link}
            complete={state.complete[bot.id] ?? false}
            onBack={() => open(null)}
            onSend={(text) => send(bot.id, text)}
            onRetry={(p) => send(p.bot, p.text, p.clientId)}
            onStop={() => linkRef.current?.send({ t: "stop", bot: bot.id })}
            onFresh={() => linkRef.current?.send({ t: "fresh", bot: bot.id })}
            onOlder={() => older(bot.id)}
          />
        ) : (
          <p className="muted">Choose a bot to chat with.</p>
        )}
      </main>
    </div>
  );
}

function botInPath(): string | null {
  const m = /^\/bots\/([^/]+)/.exec(location.pathname);
  return m ? decodeURIComponent(m[1]!) : null;
}

function preview(message: MessageView | undefined): string {
  if (!message) return "";
  if (message.role === "divider") return "New conversation";
  const text = message.text.replace(/[#*_`>]/g, "").replace(/\s+/g, " ").trim();
  return message.role === "owner" ? `You: ${text}` : text;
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
