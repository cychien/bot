import { useEffect, useReducer, useRef, useState } from "react";
import { type AttachmentRef, type BotView, DEFAULT_MODEL, type MessageView, type ServerFrame, type TabView } from "../../src/clientwire";
import { ApiError, enroll, explain, googleSignInUrl, me, signIn, signInMethods, signOut } from "./api";
import { signInRefusal } from "../../../gateway/src/signinText";
import { clear, load, save } from "./cache";
import { BotInfo } from "./BotInfo";
import { Chat } from "./Chat";
import { takeOpenIntent } from "./intent";
import { ACTIVE_EVERY_MS } from "../../src/liveness";
import { Library } from "./Library";
import { NewBot } from "./NewBot";
import { Welcome } from "./Welcome";
import { Link, type LinkState } from "./socket";
import { holdTerminal } from "./terminalHold";
import { terminalSize } from "./terminalSize";
import type { HarnessId } from "../../src/wire";
import { EMPTY, type State, closedTabs, liveTurn, mainTabOf, markOf, openTabs, reduce, runningCount } from "./store";
import { cardLine } from "../../src/catalog";


type Auth = "checking" | "signed-out" | "signed-in";

export function App() {
  // A device that was signed in opens straight to its last chats and connects at once; the check only signs it out.
  const [auth, setAuth] = useState<Auth>(() => (localStorage.getItem("signed-in") ? "signed-in" : "checking"));
  const [library, setLibrary] = useState(() => localStorage.getItem("library") !== "0");

  useEffect(() => {
    me().then(
      (who) => {
        setLibrary(who.library);
        localStorage.setItem("library", who.library ? "1" : "0");
        setAuth("signed-in");
      },
      (error) => setAuth(error instanceof ApiError && error.status === 401 ? "signed-out" : localStorage.getItem("signed-in") ? "signed-in" : "signed-out"),
    );
  }, []);

  useEffect(() => {
    if (auth === "signed-in") {
      localStorage.setItem("signed-in", "1");
      sessionStorage.removeItem(INVITE);
    }
    if (auth === "signed-out") {
      localStorage.removeItem("signed-in");
      localStorage.removeItem("library");
    }
  }, [auth]);

  if (auth === "checking") return <div className="splash" aria-busy="true" />;
  if (auth === "signed-out") return <SignIn onSignedIn={() => setAuth("signed-in")} />;
  return <Home library={library} onSignedOut={() => setAuth("signed-out")} />;
}

const INVITE = "invite";
const SPENT_INVITE = new Set(["invite_unknown", "invite_used", "invite_expired"]);

/** What the sign-in page was opened with: an invite link's code, and why the last sign-in did not happen. Both are
 * dropped from the address bar; the invite stays in this tab until it signs in, so a reload or a cancelled Google
 * sign-in keeps it. */
function arrival(): { invite: string | null; refused: string | null } {
  const query = new URLSearchParams(location.search);
  const linked = query.get("invite")?.trim();
  const reason = query.get("signin_error");
  if (linked) sessionStorage.setItem(INVITE, linked);
  if (reason && SPENT_INVITE.has(reason)) sessionStorage.removeItem(INVITE);
  if (query.has("invite") || query.has("signin_error")) {
    query.delete("invite");
    query.delete("signin_error");
    history.replaceState(null, "", `${location.pathname}${query.size ? `?${query}` : ""}`);
  }
  return { invite: sessionStorage.getItem(INVITE), refused: signInRefusal(reason) };
}

function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [{ invite, refused }] = useState(arrival);
  const [google, setGoogle] = useState<boolean | null>(null);
  const [mode, setMode] = useState<"start" | "code">("start");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(refused ?? "");

  useEffect(() => {
    signInMethods().then(
      (m) => setGoogle(m.google),
      () => setGoogle(false),
    );
  }, []);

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

  const next = location.pathname + location.search;
  return (
    <main className="signin">
      <div className="signin-card">
        <img src="/icon-192.png" alt="" width={64} height={64} className="signin-icon" />
        <h1>Bots</h1>
        <p className="muted">{invite ? "You're invited. Sign in to make your first bot." : "Your bots, each on its own computer."}</p>
        {mode === "start" ? (
          <div className="signin-methods">
            {google && (
              <a className="google wide" href={googleSignInUrl(invite, next)}>
                <GoogleMark />
                Continue with Google
              </a>
            )}
            {google !== null && !invite && (
              <button className={google ? "secondary wide" : "primary wide"} disabled={busy} onClick={() => run(signIn)}>
                Sign in with passkey
              </button>
            )}
            {google === false && (
              <button className="link" onClick={() => setMode("code")}>
                First time on this device?
              </button>
            )}
          </div>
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
            <button type="button" className="link" onClick={() => setMode("start")}>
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

function GoogleMark() {
  return (
    <svg viewBox="0 0 18 18" width="18" height="18" aria-hidden="true">
      <path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z" />
      <path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z" />
      <path fill="#FBBC05" d="M3.97 10.72A5.4 5.4 0 0 1 3.68 9c0-.6.1-1.18.29-1.72V4.95H.96A9 9 0 0 0 0 9c0 1.45.35 2.83.96 4.05l3.01-2.33z" />
      <path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z" />
    </svg>
  );
}

/** `library`: whether this account has the skills library; only the owner's does for now. */
function Home({ library, onSignedOut }: { library: boolean; onSignedOut: () => void }) {
  const [state, dispatch] = useReducer(reduce, EMPTY);
  const [loaded, setLoaded] = useState(false);
  const [link, setLink] = useState<LinkState>("connecting");
  const [place, setPlace] = useState<Place | null>(() => placeInPath());
  const selected = place?.bot ?? null;
  const lastTab = useRef(new Map<string, string>());
  const [making, setMaking] = useState(() => location.pathname === "/new");
  const [reading, setReading] = useState(() => location.pathname.startsWith("/library"));
  const [sharing, setSharing] = useState(() => location.pathname === "/settings");
  const wide = useWide();
  const narrow = useNarrow();
  const [infoOpen, setInfoOpen] = useState(() => placeInPath()?.info === true || localStorage.getItem("infoOpen") !== "0");
  const waiting = useRef(new Map<string, (frame: ServerFrame) => void>());
  const linkRef = useRef<Link | null>(null);
  const [notice, setNotice] = useState<{ tab: string; text: string } | null>(null);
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
        if (frame.t === "view") {
          setNotice(frame.reason ? { tab: frame.tab, text: frame.reason } : null);
          if (frame.terminal) holdTerminal(frame.terminal.ticket);
        }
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
      setPlace(placeInPath());
      setMaking(location.pathname === "/new");
      setReading(location.pathname.startsWith("/library"));
      setSharing(location.pathname === "/settings");
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  /** Show a bot's tab: the one named, else the one last shown on this device, else its first open tab. */
  function open(bot: string | null, replace = false, tab: string | null = bot ? (lastTab.current.get(bot) ?? null) : null, info = false) {
    const next = bot ? { bot, tab: tab === mainTabOf(bot) ? null : tab, info } : null;
    history[replace ? "replaceState" : "pushState"](null, "", pathOf(next));
    setPlace(next);
    setMaking(false);
    setReading(false);
    setSharing(false);
  }

  function toggleInfo(bot: string) {
    if (!wide) return open(bot, false, place?.tab ?? null, !place?.info);
    localStorage.setItem("infoOpen", infoOpen ? "0" : "1");
    setInfoOpen(!infoOpen);
  }

  function openShared() {
    if (location.pathname !== "/settings") history.pushState(null, "", "/settings");
    setPlace(null);
    setMaking(false);
    setReading(false);
    setSharing(true);
  }

  function startMaking() {
    history.pushState(null, "", "/new");
    setPlace(null);
    setMaking(true);
    setReading(false);
    setSharing(false);
  }

  function openLibrary() {
    if (!location.pathname.startsWith("/library")) history.pushState(null, "", "/library");
    setPlace(null);
    setMaking(false);
    setReading(true);
    setSharing(false);
  }

  function tabFrame(frame: Extract<Parameters<Link["send"]>[0], { t: "tab" }>): boolean {
    return linkRef.current?.send(frame) ?? false;
  }

  function newTab(bot: string) {
    const id = crypto.randomUUID();
    if (!tabFrame({ t: "tab", op: "open", bot, tab: id })) return;
    const now = Date.now();
    dispatch({ kind: "tab", tab: { id, bot, title: "", main: false, closedAt: null, running: false, queued: false, lastActivityAt: now, ...defaultChoice(state.bots.find((b) => b.id === bot)) } });
    open(bot, false, id);
  }

  function closeTab(tab: TabView) {
    if (!tabFrame({ t: "tab", op: "close", bot: tab.bot, tab: tab.id })) return;
    const shown = openTabs(state, tab.bot);
    const at = shown.findIndex((t) => t.id === tab.id);
    const next = shown[at + 1] ?? shown[at - 1] ?? null;
    dispatch({ kind: "tab", tab: { ...tab, closedAt: Date.now() } });
    lastTab.current.delete(tab.bot);
    open(tab.bot, true, next?.id ?? null);
  }

  function pickModel(bot: BotView, tab: TabView, model: string, effort: string | null, harness: HarnessId) {
    if (!linkRef.current?.send({ t: "model", bot: bot.id, tab: tab.id, model, effort, harness })) return;
    if (harness === (bot.harness ?? "claude")) {
      const efforts = { ...bot.efforts };
      if (effort === null) delete efforts[model];
      else efforts[model] = effort;
      dispatch({ kind: "bot", bot: { ...bot, model, efforts } });
    }
    dispatch({ kind: "tab", tab: { ...tab, model, effort, harness } });
  }

  function reopenTab(tab: TabView) {
    if (!tabFrame({ t: "tab", op: "reopen", bot: tab.bot, tab: tab.id })) return;
    dispatch({ kind: "tab", tab: { ...tab, closedAt: null } });
    open(tab.bot, false, tab.id);
    if (!state.messages[tab.id]) void older(tab.bot, tab.id);
  }

  function make(name: string, job: string, provider: string | null): Promise<string | null> {
    const clientId = crypto.randomUUID();
    return new Promise((resolve) => {
      waiting.current.set(clientId, (frame) => {
        waiting.current.delete(clientId);
        if (frame.t === "made") {
          open(frame.bot.id, true);
          resolve(null);
        } else if (frame.t === "refused") resolve(frame.reason);
      });
      if (!linkRef.current?.send(provider === null ? { t: "make", clientId, name, job } : { t: "make", clientId, name, job, provider })) {
        waiting.current.delete(clientId);
        resolve("Offline: the bot was not created.");
      }
    });
  }

  function send(bot: string, tab: string, text: string, attachments: AttachmentRef[], clientId: string = crypto.randomUUID()) {
    dispatch({ kind: "pending", pending: { clientId, bot, tab, text, attachments, at: Date.now(), failed: null } });
    if (!linkRef.current?.send({ t: "send", bot, tab, clientId, text, attachments })) {
      dispatch({ kind: "frame", frame: { t: "refused", clientId, reason: "Not sent: offline." } });
    }
  }

  async function older(bot: string, tab: string) {
    const first = state.messages[tab]?.[0];
    const res = await fetch(`/v1/client/bots/${encodeURIComponent(bot)}/messages?tab=${encodeURIComponent(tab)}&limit=50${first ? `&before=${first.id}` : ""}`, {
      credentials: "same-origin",
    });
    if (!res.ok) return;
    const { messages } = (await res.json()) as { messages: MessageView[] };
    dispatch({ kind: "older", tab, messages, complete: messages.length < 50 });
  }

  async function leave() {
    await signOut().catch(() => undefined);
    await clear();
    onSignedOut();
  }

  const bot = state.bots.find((b) => b.id === selected) ?? null;
  const tabs = bot ? withMain(openTabs(state, bot.id), state, bot) : [];
  const tab = bot ? (place?.tab ? (tabs.find((t) => t.id === place.tab) ?? null) : (tabs[0] ?? null)) : null;
  const tabId = tab?.id ?? null;

  useEffect(() => {
    if (bot && tabId) lastTab.current.set(bot.id, tabId);
  }, [bot, tabId]);

  useEffect(() => {
    if (tabId && document.visibilityState === "visible") dispatch({ kind: "seen", tab: tabId });
  }, [tabId, state.messages]);

  // The Desk pushes nothing about the tab a device has in front of the owner.
  useEffect(() => {
    const tell = () => {
      const visible = document.visibilityState === "visible" && selected !== null;
      linkRef.current?.send({ t: "focus", bot: visible ? selected : null, tab: visible ? tabId : null });
    };
    if (link === "open") tell();
    document.addEventListener("visibilitychange", tell);
    return () => document.removeEventListener("visibilitychange", tell);
  }, [selected, tabId, link]);

  // A person working in a bot keeps it watched, so the pool keeps it awake for its watch window.
  useEffect(() => {
    if (selected === null || link !== "open") return;
    let toldAt = 0;
    const tell = () => {
      const now = Date.now();
      if (document.visibilityState !== "visible" || now - toldAt < ACTIVE_EVERY_MS) return;
      toldAt = now;
      linkRef.current?.send({ t: "active", bot: selected });
    };
    const events = ["keydown", "pointerdown", "wheel", "touchstart"] as const;
    for (const e of events) window.addEventListener(e, tell, { passive: true, capture: true });
    return () => {
      for (const e of events) window.removeEventListener(e, tell, { capture: true });
    };
  }, [selected, link]);

  useEffect(() => {
    const go = (url: string) => {
      if (location.pathname !== url) history.pushState(null, "", url);
      setPlace(placeInPath());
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
    if (selected === null || state.seq === null) return;
    if (!state.bots.some((b) => b.id === selected)) open(null, true);
    else if (place?.tab && tabId === null && state.tabs.some((t) => t.id === mainTabOf(selected))) open(selected, true, null);
  }, [selected, place, tabId, state.bots, state.tabs, state.seq]);

  const showInfo = bot !== null && (wide ? infoOpen : place?.info === true);
  const elsewhere = making || reading || sharing;
  return (
    <div className={`home${bot || elsewhere ? " has-chat" : ""}${showInfo ? (wide ? " with-info" : " info-only") : ""}`}>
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
        {library && (
          <button className={`new-bot-link${reading ? " selected" : ""}`} onClick={openLibrary}>
            <span className="avatar plus" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z" />
                <path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5" />
              </svg>
            </span>
            Skills & instructions
          </button>
        )}
        <button className={`new-bot-link${sharing ? " selected" : ""}`} onClick={openShared}>
          <span className="avatar plus" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="9" cy="8" r="3" />
              <circle cx="17" cy="10" r="2.5" />
              <path d="M3 19c0-3 2.7-5 6-5s6 2 6 5M15 19c0-2 1.5-3.5 3.5-3.5S22 17 22 19" />
            </svg>
          </span>
          Shared settings
        </button>
        {link === "offline" && <p className="banner">Offline. Showing what was loaded.</p>}
        <InstallHint />
        <Notifications />
        <nav aria-label="Bots">
          {!loaded || (state.seq === null && state.bots.length === 0) ? (
            <p className="muted pad">Loading…</p>
          ) : state.bots.length === 0 ? (
            narrow ? <Welcome offline={link !== "open"} onMake={startMaking} /> : <p className="muted pad">No bots yet.</p>
          ) : (
            <ul className="bots">
              {state.bots.map((b) => {
                const last = latest(state, b.id);
                const working = runningCount(state, b.id) || openTabs(state, b.id).some((t) => liveTurn(state, t.id) !== null);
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
      <main className={`pane${bot || elsewhere ? "" : " empty"}`}>
        {sharing ? (
          <BotInfo
            scope="*"
            title="Shared settings"
            seq={state.infoSeq["*"]}
            offline={link !== "open"}
            wide={false}
            botName={(id) => state.bots.find((b) => b.id === id)?.name ?? null}
            onBack={() => open(null)}
          />
        ) : reading ? (
          <Library sync={state.library} onSync={(sync) => dispatch({ kind: "frame", frame: { t: "library", sync } })} onBack={() => open(null)} />
        ) : making ? (
          <NewBot offline={link !== "open"} onBack={() => open(null)} onMake={make} />
        ) : bot && tab ? (
          <Chat
            key={tab.id}
            bot={bot}
            tab={tab}
            tabs={tabs.map((t) => ({ tab: t, mark: t.id === tab.id ? null : markOf(state, t) }))}
            closed={closedTabs(state, bot.id)}
            running={runningCount(state, bot.id)}
            commands={state.commands[bot.id] ?? []}
            infoSeq={state.infoSeq[bot.id]}
            catalogs={state.catalogs[bot.id] ?? {}}
            messages={state.messages[tab.id] ?? []}
            pending={state.pending.filter((p) => (p.tab ?? mainTabOf(p.bot)) === tab.id)}
            live={liveTurn(state, tab.id)}
            link={link}
            complete={state.complete[tab.id] ?? false}
            onBack={() => open(null)}
            onTab={(id) => open(bot.id, false, id)}
            onNewTab={() => newTab(bot.id)}
            onRename={(title) => tabFrame({ t: "tab", op: "rename", bot: bot.id, tab: tab.id, title })}
            onClose={() => closeTab(tab)}
            onReopen={reopenTab}
            onModel={(model, effort, harness) => pickModel(bot, tab, model, effort, harness)}
            onView={(view) => {
              setNotice(null);
              linkRef.current?.send({ t: "view", bot: bot.id, tab: tab.id, view, ...terminalSize(window.innerWidth, window.innerHeight - 120) });
            }}
            notice={notice?.tab === tab.id ? notice.text : null}
            onNotice={() => setNotice(null)}
            onSend={(text, attachments) => send(bot.id, tab.id, text, attachments)}
            onResend={(p) => send(p.bot, p.tab ?? mainTabOf(p.bot), p.text, p.attachments ?? [], p.clientId)}
            onRetry={() => linkRef.current?.send({ t: "retry", bot: bot.id })}
            info={showInfo}
            onInfo={() => toggleInfo(bot.id)}
            onRenameBot={(name) => linkRef.current?.send({ t: "rename", bot: bot.id, name })}
            onDelete={() => linkRef.current?.send({ t: "delete", bot: bot.id })}
            onStop={() => linkRef.current?.send({ t: "stop", bot: bot.id, tab: tab.id })}
            onFresh={() => linkRef.current?.send({ t: "fresh", bot: bot.id, tab: tab.id })}
            onOlder={() => older(bot.id, tab.id)}
          />
        ) : !narrow && loaded && state.seq !== null && state.bots.length === 0 ? (
          <Welcome offline={link !== "open"} onMake={startMaking} />
        ) : (
          <p className="muted">Choose a bot to chat with.</p>
        )}
      </main>
      {showInfo && bot && (
        <aside className="info-pane">
          <BotInfo
            key={bot.id}
            scope={bot.id}
            title={bot.name}
            seq={state.infoSeq[bot.id]}
            offline={link !== "open"}
            wide={wide}
            runs={{ harness: bot.harness ?? "claude", harnesses: bot.harnesses ?? ["claude"], pick: (harness) => linkRef.current?.send({ t: "harness", bot: bot.id, harness }) }}
            onBack={() => toggleInfo(bot.id)}
          />
        </aside>
      )}
    </div>
  );
}

/** Where the app is: a bot, and one of its tabs (null for its Main tab). */
interface Place {
  bot: string;
  tab: string | null;
  /** The bot's info instead of its chat, on a screen too narrow for both. */
  info: boolean;
}

function placeInPath(): Place | null {
  const m = /^\/bots\/([^/]+)(?:\/tabs\/([^/]+))?(\/info)?$/.exec(location.pathname);
  return m ? { bot: decodeURIComponent(m[1]!), tab: m[2] ? decodeURIComponent(m[2]) : null, info: m[3] !== undefined } : null;
}

const WIDE = "(min-width: 1100px)";

/** Whether bots, the conversation, and the bot's info fit side by side. */
function useWide(): boolean {
  return useMedia(WIDE);
}

/** Whether the screen shows one column at a time. */
function useNarrow(): boolean {
  return useMedia("(max-width: 767px)");
}

function useMedia(media: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(media).matches);
  useEffect(() => {
    const query = window.matchMedia(media);
    const change = () => setMatches(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, [media]);
  return matches;
}

function pathOf(place: Place | null): string {
  if (!place) return "/";
  const bot = `/bots/${encodeURIComponent(place.bot)}`;
  const at = place.tab ? `${bot}/tabs/${encodeURIComponent(place.tab)}` : bot;
  return place.info ? `${at}/info` : at;
}

/** A bot's open tabs, with its Main tab drawn before the Desk has told this device of it. */
function withMain(tabs: TabView[], state: State, bot: BotView): TabView[] {
  if (state.tabs.some((t) => t.bot === bot.id && t.main)) return tabs;
  return [{ id: mainTabOf(bot.id), bot: bot.id, title: "Main", main: true, closedAt: null, running: false, queued: false, lastActivityAt: 0, ...defaultChoice(bot) }, ...tabs];
}

/** What a tab with no conversation yet runs on: the bot's agent and default model, with the effort last picked for it. */
function defaultChoice(bot: BotView | undefined): Pick<TabView, "model" | "effort" | "harness"> {
  const model = bot?.model ?? null;
  return { model, effort: bot?.efforts[model ?? DEFAULT_MODEL] ?? null, harness: bot?.harness ?? "claude" };
}

/** The newest message in any of a bot's open tabs. */
function latest(state: State, bot: string): MessageView | undefined {
  return openTabs(state, bot)
    .map((t) => state.messages[t.id]?.at(-1))
    .filter((m): m is MessageView => m !== undefined)
    .sort((a, b) => b.id - a.id)[0];
}

function lastLine(bot: BotView, working: number | boolean, last: MessageView | undefined): string {
  if (bot.state === "making") return "Setting up…";
  if (bot.state === "failed") return "Setup failed";
  if (bot.state === "deleting") return "Deleting…";
  if (working && !bot.online && bot.paused) return "Paused";
  if (working && !bot.online && bot.waiting !== undefined) return "Waiting…";
  if (typeof working === "number" && working > 1) return `${working} tabs working…`;
  return working ? "Working…" : preview(last);
}

function preview(message: MessageView | undefined): string {
  if (!message) return "";
  if (message.role === "divider") return "New conversation";
  if (message.role === "card") return message.card ? `${cardLine(message.card)}${message.card.outcome ? ` · ${message.card.outcome}` : ""}` : "";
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
