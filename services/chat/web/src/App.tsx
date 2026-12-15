import { useEffect, useReducer, useRef, useState } from "react";
import type { AttachmentRef, BotView, MessageView, ServerFrame } from "../../src/clientwire";
import { ApiError, enroll, explain, me, signIn, signOut } from "./api";
import { clear, load, save } from "./cache";
import { Chat } from "./Chat";
import { takeOpenIntent } from "./intent";
import { NewBot } from "./NewBot";
import { Link, type LinkState } from "./socket";
import { EMPTY, liveTurn, reduce } from "./store";


type Auth = "checking" | "signed-out" | "signed-in";

export function App() {
  // A device that was signed in opens straight to its last chats and connects at once; the check only signs it out.
  const [auth, setAuth] = useState<Auth>(() => (localStorage.getItem("signed-in") ? "signed-in" : "checking"));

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
  const [making, setMaking] = useState(() => location.pathname === "/new");
  const waiting = useRef(new Map<string, (frame: ServerFrame) => void>());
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
      (frame) => {
        dispatch({ kind: "frame", frame });
        if ((frame.t === "made" || frame.t === "refused") && frame.clientId) waiting.current.get(frame.clientId)?.(frame);
      },
      (s) => (s === "signed-out" ? onSignedOut() : setLink(s)),
      () => seq.current,
    );
    linkRef.current = l;
    l.start();
    return () => l.stop();
  }, [loaded, onSignedOut]);

  useEffect(() => {
    const onPop = () => {
      setSelected(botInPath());
      setMaking(location.pathname === "/new");
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  function open(bot: string | null, replace = false) {
    history[replace ? "replaceState" : "pushState"](null, "", bot ? `/bots/${encodeURIComponent(bot)}` : "/");
    setSelected(bot);
    setMaking(false);
  }

  function startMaking() {
    history.pushState(null, "", "/new");
    setSelected(null);
    setMaking(true);
  }

  function make(name: string, job: string): Promise<string | null> {
    const clientId = crypto.randomUUID();
    return new Promise((resolve) => {
      waiting.current.set(clientId, (frame) => {
        waiting.current.delete(clientId);
        if (frame.t === "made") {
          open(frame.bot.id, true);
          resolve(null);
        } else if (frame.t === "refused") resolve(frame.reason);
      });
      if (!linkRef.current?.send({ t: "make", clientId, name, job })) {
        waiting.current.delete(clientId);
        resolve("Offline: the bot was not created.");
      }
    });
  }

  function send(bot: string, text: string, attachments: AttachmentRef[], clientId: string = crypto.randomUUID()) {
    dispatch({ kind: "pending", pending: { clientId, bot, text, attachments, at: Date.now(), failed: null } });
    if (!linkRef.current?.send({ t: "send", bot, tab: null, clientId, text, attachments })) {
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

  // The Desk pushes nothing about the bot a device has in front of the owner.
  useEffect(() => {
    const tell = () => linkRef.current?.send({ t: "focus", bot: document.visibilityState === "visible" ? selected : null, tab: null });
    if (link === "open") tell();
    document.addEventListener("visibilitychange", tell);
    return () => document.removeEventListener("visibilitychange", tell);
  }, [selected, link]);

  useEffect(() => {
    const go = (url: string) => {
      if (location.pathname !== url) history.pushState(null, "", url);
      setSelected(botInPath());
      setMaking(false);
    };
    const onMessage = (e: MessageEvent) => {
      const url = (e.data as { open?: unknown } | null)?.open;
      if (typeof url !== "string" || !url.startsWith("/bots/")) return;
      void takeOpenIntent();
      go(url);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void takeOpenIntent().then((url) => url && go(url));
    };
    onVisible();
    navigator.serviceWorker?.addEventListener("message", onMessage);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      navigator.serviceWorker?.removeEventListener("message", onMessage);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  useEffect(() => {
    if (selected !== null && state.seq !== null && !state.bots.some((b) => b.id === selected)) open(null, true);
  }, [selected, state.bots, state.seq]);

  return (
    <div className={`home${bot || making ? " has-chat" : ""}`}>
      <aside className="sidebar">
        <header className="sidebar-head">
          <h1>Bots</h1>
          <button className="quiet" onClick={leave}>
            Sign out
          </button>
        </header>
        <button className={`new-bot-link${making ? " selected" : ""}`} onClick={startMaking}>
          <span className="avatar plus" aria-hidden="true">
            +
          </span>
          New bot
        </button>
        {link === "offline" && <p className="banner">Offline. Showing what was loaded.</p>}
        <InstallHint />
        <Notifications />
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
                        <span className="bot-last">{lastLine(b, working, last)}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </nav>
      </aside>
      <main className={`pane${bot || making ? "" : " empty"}`}>
        {making ? (
          <NewBot offline={link !== "open"} onBack={() => open(null)} onMake={make} />
        ) : bot ? (
          <Chat
            key={bot.id}
            bot={bot}
            commands={state.commands[bot.id] ?? []}
            messages={state.messages[bot.id] ?? []}
            pending={state.pending.filter((p) => p.bot === bot.id)}
            live={liveTurn(state, bot.id)}
            link={link}
            complete={state.complete[bot.id] ?? false}
            onBack={() => open(null)}
            onSend={(text, attachments) => send(bot.id, text, attachments)}
            onResend={(p) => send(p.bot, p.text, p.attachments ?? [], p.clientId)}
            onRetry={() => linkRef.current?.send({ t: "retry", bot: bot.id })}
            onDelete={() => linkRef.current?.send({ t: "delete", bot: bot.id })}
            onStop={() => linkRef.current?.send({ t: "stop", bot: bot.id, tab: null })}
            onFresh={() => linkRef.current?.send({ t: "fresh", bot: bot.id, tab: null })}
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

function lastLine(bot: BotView, working: boolean, last: MessageView | undefined): string {
  if (bot.state === "making") return "Setting up…";
  if (bot.state === "failed") return "Setup failed";
  if (bot.state === "deleting") return "Deleting…";
  return working ? "Working…" : preview(last);
}

function preview(message: MessageView | undefined): string {
  if (!message) return "";
  if (message.role === "divider") return "New conversation";
  if (message.role === "card") return message.card ? `${message.card.title}${message.card.outcome ? ` ${message.card.outcome}` : ""}` : "";
  const words = message.text.replace(/[#*_`>]/g, "").replace(/\s+/g, " ").trim();
  const files = message.attachments?.length ?? 0;
  const text = words || (files === 1 ? (message.attachments[0]!.mime.startsWith("image/") ? "Photo" : message.attachments[0]!.name) : files > 1 ? `${files} files` : "");
  return message.role === "owner" ? `You: ${text}` : text;
}

/** A button the owner taps to get notified on this device: browsers, and iOS above all, ask only from a tap. Once
 * allowed, the subscription is sent again at each start, so a renewed one reaches the Desk. */
function Notifications() {
  const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const ios = /iPhone|iPad/.test(navigator.userAgent);
  const standalone = window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
  const [permission, setPermission] = useState(() => (supported ? Notification.permission : "denied"));
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (permission === "granted") subscribe().catch(() => {});
  }, [permission]);

  if (!supported || (ios && !standalone) || permission === "granted") return null;
  if (permission === "denied") return null;
  return (
    <div className="banner hint">
      <span>{problem ?? "Get notified when a bot finishes or needs your OK."}</span>
      <button
        className="quiet strong"
        onClick={async () => {
          try {
            const answer = await Notification.requestPermission();
            setPermission(answer);
            if (answer !== "granted") setProblem("Notifications are off for this app.");
          } catch (error) {
            setProblem(error instanceof Error ? error.message : String(error));
          }
        }}
      >
        Turn on
      </button>
    </div>
  );
}

async function subscribe(): Promise<void> {
  const { key } = (await (await fetch("/v1/client/push", { credentials: "same-origin" })).json()) as { key: string | null };
  if (!key) return;
  const registration = await navigator.serviceWorker.ready;
  const subscription = (await registration.pushManager.getSubscription()) ?? (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
  await fetch("/v1/client/push", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ subscription: subscription.toJSON() }),
  });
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
