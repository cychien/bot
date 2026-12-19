import { lazy, Suspense, useCallback, useEffect, useReducer, useRef, useState } from "react";
import { type AttachmentRef, type BotView, DEFAULT_MODEL, type MessageView, type ServerFrame, type TabView } from "../../src/clientwire";
import { ApiError, me, signOut } from "./api";
import { TurnTimings } from "./latency";
import { clear, load, save } from "./cache";
import { Chat } from "./Chat";
import { takeOpenIntent } from "./intent";
import { ACTIVE_EVERY_MS } from "../../src/liveness";
import type { Make } from "./NewBot";
import { Spinner } from "./ui/spinner";
import { INVITE, finishWindowSignIn } from "./signInWindow";
import { ShowSidebar, Sidebar } from "./Sidebar";
import { warmHero } from "./ui/mark";
import { useSetup } from "./setup";
import { Welcome } from "./Welcome";
import { Link, type LinkState } from "./socket";
import { holdTerminal } from "./terminalHold";
import { terminalSize } from "./terminalSize";
import type { HarnessId } from "../../src/wire";
import { EMPTY, cacheChanged, type State, liveTurn, mainTabOf, markOf, openTabs, reduce, runningCount } from "./store";

const SignIn = lazy(() => import("./SignIn").then((m) => ({ default: m.SignIn })));
const NewBot = lazy(() => import("./NewBot").then((m) => ({ default: m.NewBot })));
const SharedSettings = lazy(() => import("./SharedSettings").then((m) => ({ default: m.SharedSettings })));
const Library = lazy(() => import("./Library").then((m) => ({ default: m.Library })));
const BotPanel = lazy(() => import("./BotPanel").then((m) => ({ default: m.BotPanel })));
const loading = <div className="grid h-full place-items-center"><Spinner size={20} /></div>;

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
      finishWindowSignIn();
    }
    if (auth === "signed-out") {
      localStorage.removeItem("signed-in");
      localStorage.removeItem("library");
    }
  }, [auth]);

  if (auth === "checking") return <div className="splash" aria-busy="true" />;
  if (auth === "signed-out") return <Suspense fallback={loading}><SignIn onSignedIn={() => setAuth("signed-in")} /></Suspense>;
  return <Home library={library} onSignedOut={() => setAuth("signed-out")} />;
}

/** `library`: whether this account has the skills library; only the owner's does for now. */
function Home({ library, onSignedOut }: { library: boolean; onSignedOut: () => void }) {
  const [state, dispatch] = useReducer(reduce, EMPTY);
  const [timings] = useState(() => new TurnTimings());
  const saved = useRef<State | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [link, setLink] = useState<LinkState>("connecting");
  const [place, setPlace] = useState<Place | null>(() => placeInPath());
  const selected = place?.bot ?? null;
  const lastTab = useRef(new Map<string, string>());
  const [making, setDialog] = useState<boolean | null>(() => location.pathname === "/new" ? true : null);
  const setMaking = (open: boolean) => setDialog((previous) => previous === null && !open ? null : open);
  const [reading, setReading] = useState(() => location.pathname.startsWith("/library"));
  const [sharing, setSharing] = useState(() => location.pathname === "/settings");
  const setup = useSetup();
  const wide = useWide();
  const narrow = useNarrow();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("sidebar") === "collapsed");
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
    if (loaded && cacheChanged(saved.current, state)) {
      saved.current = state;
      void save(state);
    }
  }, [state, loaded]);

  useEffect(() => {
    localStorage.setItem("sidebar", collapsed ? "collapsed" : "open");
  }, [collapsed]);

  useEffect(() => {
    if (loaded && state.bots.length === 0) warmHero();
  }, [loaded]);

  useEffect(() => {
    if (!loaded) return;
    const l = new Link(
      (frame) => {
        dispatch({ kind: "frame", frame });
        const timing = timings.frame(frame);
        if (timing && !document.hidden) linkRef.current?.send(timing);
        if ((frame.t === "made" || frame.t === "refused") && frame.clientId) waiting.current.get(frame.clientId)?.(frame);
        if (frame.t === "view") {
          setNotice(frame.reason ? { tab: frame.tab, text: frame.reason } : null);
          if (frame.terminal) holdTerminal(frame.terminal.ticket);
        }
      },
      (s) => {
        if (s !== "open") timings.reset();
        if (s === "signed-out") onSignedOut();
        else setLink(s);
      },
      () => seq.current,
    );
    linkRef.current = l;
    l.start();
    const visibility = () => { if (document.hidden) timings.reset(); };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      l.stop();
    };
  }, [loaded, onSignedOut, timings]);

  useEffect(() => {
    const onPop = () => {
      setPlace(placeInPath());
      setMaking(false);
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
    setMaking(true);
  }

  // Until a harness is connected the app is its Welcome page: a bot made before would have nothing to think with.
  useEffect(() => {
    if (setup.done !== false) return;
    if (location.pathname !== "/") history.replaceState(null, "", "/");
    setPlace(null);
    setMaking(false);
    setReading(false);
    setSharing(false);
  }, [setup.done]);

  // `/new` opens the New bot dialog over the home page; the dialog itself has no address.
  useEffect(() => {
    if (location.pathname === "/new") history.replaceState(null, "", "/");
  }, []);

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
    if (lastTab.current.get(tab.bot) === tab.id) lastTab.current.delete(tab.bot);
    if (place?.bot === tab.bot && tabId === tab.id) open(tab.bot, true, next?.id ?? null, place.info);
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

  const make: Make = ({ name, job, provider, harness, avatar }) => {
    const clientId = crypto.randomUUID();
    return new Promise((resolve) => {
      waiting.current.set(clientId, (frame) => {
        waiting.current.delete(clientId);
        if (frame.t === "made") {
          open(frame.bot.id, true);
          resolve(null);
        } else if (frame.t === "refused") resolve(frame.reason);
      });
      if (!linkRef.current?.send({ t: "make", clientId, name, job, harness, ...(provider === null ? {} : { provider }), ...(avatar === null ? {} : { avatar }) })) {
        waiting.current.delete(clientId);
        resolve("Offline: the bot was not created.");
      }
    });
  };

  const send = useCallback((bot: string, tab: string, text: string, attachments: AttachmentRef[], clientId: string = crypto.randomUUID()) => {
    dispatch({ kind: "pending", pending: { clientId, bot, tab, text, attachments, at: Date.now(), failed: null } });
    if (!linkRef.current?.send({ t: "send", bot, tab, clientId, text, attachments })) {
      dispatch({ kind: "frame", frame: { t: "refused", clientId, reason: "Not sent: offline." } });
    } else if (!document.hidden) timings.start(clientId);
  }, [timings]);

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
  const sendHere = useCallback((text: string, attachments: AttachmentRef[]) => {
    if (selected && tabId) send(selected, tabId, text, attachments);
  }, [send, selected, tabId]);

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
  const locked = setup.done === false || (setup.done === null && state.bots.length === 0);
  const elsewhere = !locked && (reading || sharing);
  const chatting = !locked && bot !== null;
  const welcoming = !narrow && (locked || (loaded && state.seq !== null && state.bots.length === 0));
  return (
    <div className={`home${chatting || elsewhere ? " has-chat" : ""}${showInfo ? (wide ? " with-info" : " info-only") : ""}${collapsed && !narrow ? " sidebar-collapsed" : ""}`}>
      <Sidebar
        state={state}
        loaded={loaded}
        link={link}
        narrow={narrow}
        library={library}
        selected={selected}
        sharing={sharing && !locked}
        setup={setup}
        locked={locked}
        onHome={() => open(null)}
        onOpen={(b) => open(b)}
        onShared={openShared}
        onLibrary={openLibrary}
        onNew={startMaking}
        onCollapse={() => setCollapsed(true)}
        onSignOut={() => void leave()}
      />
      {collapsed && !narrow && <ShowSidebar onClick={() => setCollapsed(false)} />}
      <main className={`pane${chatting || elsewhere || welcoming ? "" : " empty"}`}>
        {locked ? (
          <Welcome offline={link !== "open"} setup={setup} onMake={startMaking} />
        ) : sharing ? (
          <Suspense fallback={loading}>
            <SharedSettings seq={state.infoSeq["*"]} offline={link !== "open"} botName={(id) => state.bots.find((b) => b.id === id)?.name ?? null} onBack={() => open(null)} />
          </Suspense>
        ) : reading ? (
          <Suspense fallback={loading}>
            <Library sync={state.library} onSync={(sync) => dispatch({ kind: "frame", frame: { t: "library", sync } })} onBack={() => open(null)} />
          </Suspense>
        ) : bot && tab ? (
          <Chat
            key={tab.id}
            bot={bot}
            tab={tab}
            tabs={tabs.map((t) => ({ tab: t, mark: markOf(state, t) }))}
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
            onModel={(model, effort, harness) => pickModel(bot, tab, model, effort, harness)}
            onView={(view) => {
              setNotice(null);
              linkRef.current?.send({ t: "view", bot: bot.id, tab: tab.id, view, ...terminalSize(window.innerWidth, window.innerHeight - 120) });
            }}
            notice={notice?.tab === tab.id ? notice.text : null}
            onNotice={() => setNotice(null)}
            onWake={() => linkRef.current?.send({ t: "focus", bot: bot.id, tab: tab.id })}
            onSend={sendHere}
            onResend={(p) => send(p.bot, p.tab ?? mainTabOf(p.bot), p.text, p.attachments ?? [], p.clientId)}
            onRetry={() => linkRef.current?.send({ t: "retry", bot: bot.id })}
            info={showInfo}
            onInfo={() => toggleInfo(bot.id)}
            onStop={() => linkRef.current?.send({ t: "stop", bot: bot.id, tab: tab.id })}
            onFresh={() => linkRef.current?.send({ t: "fresh", bot: bot.id, tab: tab.id })}
            onOlder={() => older(bot.id, tab.id)}
          />
        ) : welcoming ? (
          <Welcome offline={link !== "open"} setup={setup} onMake={startMaking} />
        ) : (
          <p className="muted">Choose a bot to chat with.</p>
        )}
      </main>
      {making !== null && (
        <Suspense fallback={null}>
          <NewBot open={making && !locked} offline={link !== "open"} onClose={() => setMaking(false)} onMake={make} />
        </Suspense>
      )}
      {showInfo && chatting && bot && (
        <aside className="info-pane">
          <Suspense fallback={loading}>
            <BotPanel
              key={bot.id}
              bot={bot}
              seq={state.infoSeq[bot.id]}
              sessions={tabs.map((t) => ({ tab: t, mark: markOf(state, t) }))}
              offline={link !== "open"}
              wide={wide}
              onBack={() => toggleInfo(bot.id)}
              onOpenTab={(id) => open(bot.id, false, id)}
              onCloseTab={closeTab}
              onHarness={(harness) => linkRef.current?.send({ t: "harness", bot: bot.id, harness })}
              onAvatar={(image) => linkRef.current?.send({ t: "avatar", bot: bot.id, image })}
              onDelete={() => linkRef.current?.send({ t: "delete", bot: bot.id })}
            />
          </Suspense>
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

