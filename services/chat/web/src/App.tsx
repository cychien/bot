import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { type AttachmentRef, type BotView, DEFAULT_MODEL, type ServerFrame, type TabView } from "../../src/clientwire";
import { ApiError, chatHistory, me, sessionTab, signOut } from "./api";
import { Front } from "./front";
import { useHere } from "./here";
import { TurnTimings } from "./latency";
import { clear, load, save } from "./cache";
import { LendNetwork } from "./LendNetwork";
import { macApp, useMacState } from "./macApp";
import { takeOpenIntent } from "./intent";
import { putBack } from "./drafts";
import { useFreshPage } from "./useFreshPage";
import type { Make } from "./NewBot";
import { landFace, liftFace } from "./newBotFlight";
import { PANEL_CLOSE_MS, Shell } from "./Shell";
import { Spinner } from "./ui/spinner";
import { INVITE, finishWindowSignIn } from "./signInWindow";
import { Sidebar } from "./Sidebar";
import { closeSeen, useNotifications } from "./notifications";
import type { SettingsPath } from "./SharedSettings";
import { warmHero } from "./ui/mark";
import { useLinger } from "./ui/motion";
import { forgetSetup, useSetup } from "./setup";
import { NoBots, Welcome } from "./Welcome";
import { type Cursor, Link, type LinkState } from "./socket";
import { holdTerminal } from "./terminalHold";
import { terminalSize } from "./terminalSize";
import type { HarnessId } from "../../src/wire";
import { EMPTY, type State, conversationOf, landing, liveTurn, mainTabOf, openQuestion, markOf, markElsewhere, openTabs, recentSessions, reduce, runningCount, tabLayout, unreadBy } from "./store";

const Inbox = lazy(() => import("./Inbox").then((m) => ({ default: m.Inbox })));
const Chat = lazy(() => import("./Chat").then((m) => ({ default: m.Chat })));
const SignIn = lazy(() => import("./SignIn").then((m) => ({ default: m.SignIn })));
const NewBot = lazy(() => import("./NewBot").then((m) => ({ default: m.NewBot })));
const SettingsPage = lazy(() => import("./SharedSettings").then((m) => ({ default: m.SettingsPage })));
const GetMac = lazy(() => import("./GetMac").then((m) => ({ default: m.GetMac })));
const OpenApp = lazy(() => import("./OpenApp").then((m) => ({ default: m.OpenApp })));
const Library = lazy(() => import("./Library").then((m) => ({ default: m.Library })));
const Screen = lazy(() => import("./Screen").then((m) => ({ default: m.Screen })));
const BotPanel = lazy(() => import("./BotPanel").then((m) => ({ default: m.BotPanel })));
const loading = <div className="grid h-full place-items-center"><Spinner size={20} /></div>;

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
    if (auth === "signed-in") {
      localStorage.setItem("signed-in", "1");
      sessionStorage.removeItem(INVITE);
      finishWindowSignIn();
    }
    if (auth === "signed-out") {
      localStorage.removeItem("signed-in");
      forgetSetup();
      void clear();
    }
  }, [auth]);

  if (location.pathname === "/mac") return <Suspense fallback={loading}><GetMac /></Suspense>;
  if (auth === "checking") return <div className="splash" aria-busy="true" />;
  if (auth === "signed-out") return <Suspense fallback={loading}><SignIn onSignedIn={() => setAuth("signed-in")} /></Suspense>;
  const challenge = location.pathname === "/open-app" ? new URLSearchParams(location.search).get("challenge") : null;
  if (challenge) return <Suspense fallback={loading}><OpenApp challenge={challenge} /></Suspense>;
  return <Home onSignedOut={() => setAuth("signed-out")} />;
}

function Home({ onSignedOut }: { onSignedOut: () => void }) {
  const [state, dispatch] = useReducer(reduce, EMPTY);
  const [timings] = useState(() => new TurnTimings());
  const saved = useRef<State | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [link, setLink] = useState<LinkState>("connecting");
  const [place, setPlace] = useState<Place | null>(() => placeInPath());
  const [homeId, setHomeId] = useState<string | null>(null);
  const [making, setDialog] = useState<boolean | null>(() => location.pathname === "/new" ? true : null);
  const setMaking = (open: boolean) => setDialog((previous) => previous === null && !open ? null : open);
  const [page, setPage] = useState(pageInPath);
  const notifications = useNotifications();
  const setup = useSetup();
  const mac = useMacState();
  const wide = useWide();
  const roomy = useMedia(ROOMY);
  const narrow = useNarrow();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("sidebar") === "collapsed");
  const [screenFull, setScreenFull] = useState(false);
  const [infoOpen, setInfoOpen] = useState(() => placeInPath()?.info === true || localStorage.getItem("infoOpen") === "1");
  const waiting = useRef(new Map<string, (frame: ServerFrame) => void>());
  const linkRef = useRef<Link | null>(null);
  const [front] = useState(() => new Front((frame) => linkRef.current?.send(frame) ?? false));
  const [born, setBorn] = useState<{ bot: string; from: DOMRect } | null>(null);
  const [notice, setNotice] = useState<{ tab: string; text: string } | null>(null);
  const cursor = useRef<Cursor>(state);
  cursor.current = state;
  const pending = useRef(state.pending);
  pending.current = state.pending;
  const stops = useRef(new Set<string>());

  useEffect(() => {
    load().then((cached) => {
      if (cached) dispatch({ kind: "restore", state: cached });
      setLoaded(true);
    });
  }, []);

  useEffect(() => {
    if (!loaded) return;
    void save(state, saved.current);
    saved.current = state;
  }, [state, loaded]);

  useFreshPage();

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
        if (frame.t === "event" && frame.kind === "unsent" && stops.current.has(frame.by)) putBack(frame.message);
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
      () => cursor.current,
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
      setPage(pageInPath());
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  function open(bot: string | null, replace = false, tab: string | null = null, info = false, message?: number, screen = false) {
    const next = bot ? { bot, tab, info, message, screen } : null;
    history[replace ? "replaceState" : "pushState"](null, "", pathOf(next));
    setPlace(next);
    setMaking(false);
    setPage(null);
  }

  useLayoutEffect(() => {
    if (born) landFace(born.from, born.bot);
  }, [born]);

  function toggleInfo(bot: string) {
    if (watching) {
      if (wide) setInfoOpen(true);
      return open(bot, false, tabId, !wide);
    }
    if (!wide) return open(bot, false, place?.tab ?? null, !place?.info, place?.message);
    localStorage.setItem("infoOpen", infoOpen ? "0" : "1");
    setInfoOpen(!infoOpen);
  }

  function openPage(path: SettingsPath | "/inbox", replace = false) {
    if (location.pathname !== path) history[replace ? "replaceState" : "pushState"](null, "", path);
    setPlace(null);
    setMaking(false);
    setPage(path);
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
    setPage(null);
  }, [setup.done]);

  // `/new` opens the New bot dialog over the home page; the dialog itself has no address.
  useEffect(() => {
    if (location.pathname === "/new") history.replaceState(null, "", "/");
  }, []);

  function tabFrame(frame: Extract<Parameters<Link["send"]>[0], { t: "tab" }>): boolean {
    return linkRef.current?.send(frame) ?? false;
  }

  function newTab(bot: string): string | null {
    const id = crypto.randomUUID();
    if (!tabFrame({ t: "tab", op: "open", bot, tab: id })) return null;
    const now = Date.now();
    dispatch({ kind: "tab", tab: { id, bot, title: "", main: false, closedAt: null, running: false, queued: false, lastActivityAt: now, ...defaultChoice(state.bots.find((b) => b.id === bot)) } });
    dispatch({ kind: "older", tab: id, messages: [], complete: true });
    open(bot, false, id);
    return id;
  }

  function showView(bot: string, tab: string, view: "chat" | "terminal") {
    setNotice(null);
    linkRef.current?.send({ t: "view", bot, tab, view, ...terminalSize(window.innerWidth, window.innerHeight - 120) });
  }

  function openFromList(bot: string, target = landing(state, bot)) {
    if (target) open(bot, false, target.tab, false, target.message);
    else open(bot);
  }

  function orderBots(bots: string[]) {
    if (linkRef.current?.send({ t: "order", bots })) dispatch({ kind: "order", bots });
  }

  function closeTab(tab: TabView) {
    const active = tabId === tab.id;
    dispatch({ kind: "close-tab", bot: tab.bot, id: tab.id });
    tabFrame({ t: "tab", op: "leave", bot: tab.bot, tab: tab.id });
    if (active) open(tab.bot, true, null, place?.info);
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

  const make: Make = ({ clientId, name, job, provider, harness, avatar }) => {
    return new Promise((resolve) => {
      waiting.current.set(clientId, (frame) => {
        waiting.current.delete(clientId);
        if (frame.t === "made") {
          const from = liftFace();
          setBorn(from && { bot: frame.bot.id, from });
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
    if (linkRef.current?.send({ t: "send", bot, tab, clientId, text, attachments }) && !document.hidden) timings.start(clientId);
  }, [timings]);

  // Any of these may have arrived already: the Desk takes each client id once.
  useEffect(() => {
    if (link !== "open") return;
    for (const { failed, at, ...message } of pending.current) if (!failed) linkRef.current?.send({ t: "send", ...message });
  }, [link]);

  async function older(bot: string, tab: string) {
    const first = state.messages[tab]?.[0];
    const page = await chatHistory(bot, tab, 50, first?.id).catch(() => null);
    if (page) dispatch({ kind: "older", tab, messages: page.messages, complete: page.messages.length < 50 });
  }

  async function leave() {
    await signOut().catch(() => undefined);
    onSignedOut();
  }

  const locked = setup.done === false || (setup.done === null && state.bots.length === 0);
  const elsewhere = !locked && page !== null;
  const atHome = !place && !narrow && !locked && !elsewhere;
  // Home opens the first bot and stays on it when the list is reordered.
  const homeBot = atHome ? state.bots.find((b) => b.id === homeId) ?? state.bots[0] : undefined;
  if (homeId !== (homeBot?.id ?? null)) setHomeId(homeBot?.id ?? null);
  const bot = (place ? state.bots.find((b) => b.id === place.bot) : homeBot) ?? null;
  const selected = bot?.id ?? null;
  const layout = bot ? tabLayout(state, bot.id) : null;
  const tabOf = (id: string | null | undefined) => (bot && id ? state.tabs.find((t) => t.id === id && t.bot === bot.id) : undefined);
  const wanted = bot ? place?.tab ?? null : null;
  const requested = tabOf(wanted);
  const tab = wanted ? (requested?.closedAt === null ? requested : null) : tabOf(layout?.active) ?? null;
  const tabId = tab?.id ?? null;
  const sessionOf = (tab: TabView) => ({ tab, mark: markOf(state, tab) });
  const shown = layout ? layout.open.map(tabOf).filter((t) => t !== undefined) : [];
  if (tab && !shown.includes(tab)) shown.push(tab);
  const sendHere = useCallback((text: string, attachments: AttachmentRef[]) => {
    if (selected && tabId) send(selected, tabId, text, attachments);
  }, [send, selected, tabId]);

  function stopHere() {
    if (!selected || !tabId) return;
    const clientId = crypto.randomUUID();
    stops.current.add(clientId);
    linkRef.current?.send({ t: "stop", bot: selected, tab: tabId, clientId });
  }

  const opened = useRef<Place | null>(null);
  useEffect(() => {
    if (requested && requested.closedAt !== null && link === "open") {
      if (opened.current === place && requested.automation) {
        openPage("/inbox", true);
        return;
      }
      const { bot, id } = requested;
      if (!tabFrame({ t: "tab", op: "reopen", bot, tab: id })) return;
      dispatch({ kind: "tab", tab: { ...requested, closedAt: null } });
    } else {
      if (requested?.closedAt === null) opened.current = place;
      if (selected && tabId && tabId !== layout?.active) dispatch({ kind: "select-tab", bot: selected, id: tabId });
    }
  }, [selected, requested, tabId, layout?.active, link, place]);

  const reads = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel("bucky-seen");
    reads.current = channel;
    channel.onmessage = ({ data }: MessageEvent<State["seen"]>) => dispatch({ kind: "seen", seen: data });
    return () => channel.close();
  }, []);

  const chatting = !locked && bot !== null;
  const watching = chatting && tab !== null && place?.screen === true;
  const screenBeside = watching && roomy && !screenFull;
  const focused = useWindowFocus();
  const visibleTab = focused && chatting && !making && (watching ? screenBeside : wide || !place?.info) ? tabId : null;
  const target = visibleTab && place?.tab === visibleTab ? place.message : undefined;
  useEffect(() => {
    if (target && link === "open") readInbox(target, false);
  }, [target, link]);
  const here = useHere();
  const latest = visibleTab && here ? state.messages[visibleTab]?.at(-1)?.id ?? 0 : 0;
  const seen = visibleTab ? state.seen[visibleTab] ?? 0 : 0;
  useLayoutEffect(() => {
    if (!visibleTab || latest <= seen) return;
    const update = { [visibleTab]: latest };
    dispatch({ kind: "seen", seen: update });
    reads.current?.postMessage(update);
  }, [visibleTab, latest, seen]);

  useEffect(() => void closeSeen(state.seen), [state.seen]);

  const newest = useMemo(() => Math.max(0, ...Object.values(state.messages).map((list) => list.at(-1)?.id ?? 0)), [state.messages]);
  useEffect(() => {
    if (link === "open") front.show(selected && visibleTab ? { bot: selected, tab: visibleTab } : null, here);
  }, [front, selected, visibleTab, link, here, newest]);

  useEffect(() => {
    const go = (url: string) => {
      if (location.pathname + location.search !== url) history.pushState(null, "", url);
      const next = placeInPath();
      setPlace(next && { ...next, tab: next.tab ?? mainTabOf(next.bot) });
      setMaking(false);
      setPage(pageInPath());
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
    const stopOpening = macApp?.onOpen(go);
    return () => {
      stopOpening?.();
      navigator.serviceWorker?.removeEventListener("message", onMessage);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  useEffect(() => {
    if (!place || state.seq === null) return;
    if (!selected) open(null, true);
  }, [selected, place, state.seq]);

  // A session this device does not hold, such as one from a notification or an old link.
  const missing = wanted && !requested && link === "open" && state.seq !== null ? wanted : null;
  useEffect(() => {
    if (!missing || !selected) return;
    let current = true;
    sessionTab(selected, missing).then(
      ({ tab }) => { if (current) dispatch({ kind: "tab", tab }); },
      (error) => {
        if (!current || !(error instanceof ApiError) || error.status !== 404) return;
        open(selected, true, null, place?.info);
        if (layout?.active) setNotice({ tab: layout.active, text: "That session was deleted." });
      },
    );
    return () => { current = false; };
  }, [selected, missing]);

  const screenStays = useLinger(screenBeside, PANEL_CLOSE_MS);
  const showInfo = bot !== null && !watching && (wide ? infoOpen : place?.info === true);
  const beside = showInfo && chatting && wide;
  const infoStays = useLinger(beside, PANEL_CLOSE_MS);
  const toggleScreen = useCallback(() => {
    if (!selected || !tabId) return;
    if (watching && history.state?.overChat) return history.back();
    setScreenFull(false);
    open(selected, watching, tabId, false, undefined, !watching);
    if (!watching) history.replaceState({ overChat: true }, "");
  }, [selected, tabId, watching]);
  const sidebar = narrow || !collapsed;
  function readInbox(id: number, through: boolean) {
    linkRef.current?.send({ t: "inbox-read", id, through });
  }
  const chat = bot && {
    bot,
    tabs: shown.map(sessionOf),
    recent: recentSessions(state, bot.id).map(sessionOf),
    elsewhere: markElsewhere(state, bot.id),
    sessionOf: (tab: TabView) => sessionOf(tabOf(tab.id) ?? tab),
    onCloseTab: closeTab,
    link,
    info: showInfo,
    onBack: () => open(null),
    onInfo: () => toggleInfo(bot.id),
    screen: watching,
    onScreen: toggleScreen,
    onBilling: () => openPage("/billing"),
    onOpenTab: (id: string) => open(bot.id, false, id, false, undefined, screenBeside),
    onOpenSession: (tab: TabView, message?: number) => {
      if (!tabOf(tab.id)) dispatch({ kind: "tab", tab });
      open(bot.id, false, tab.id, false, message);
    },
    onNewTab: () => void newTab(bot.id),
  };
  return (
    <Shell
      className={`home${chatting || elsewhere ? " has-chat" : ""}${screenBeside ? " with-screen" : watching ? " info-only" : showInfo ? (wide ? " with-info" : " info-only") : ""}${sidebar ? "" : " sidebar-collapsed"}`}
      view={`${selected ?? page}:${wide}:${narrow}`}
      sidebar={sidebar}
      panel={screenBeside ? "screen" : beside ? "info" : null}
    >
      <Sidebar
        state={state}
        loaded={loaded}
        link={link}
        narrow={narrow}
        selected={selected}
        collapsed={!sidebar}
        page={locked ? null : page}
        setup={setup}
        locked={locked}
        onHome={() => open(null)}
        onOpen={openFromList}
        onOrder={orderBots}
        onPage={openPage}
        onNew={startMaking}
        onCollapse={() => setCollapsed(!collapsed)}
        onSignOut={() => void leave()}
      />
      <main data-glide={chatting ? undefined : "center"} className={`pane${chatting || elsewhere || locked ? "" : " empty"}`}>
        {locked ? (
          <Welcome offline={link !== "open"} setup={setup} onMake={startMaking} />
        ) : page === "/inbox" ? (
          <Suspense fallback={loading}>
            <Inbox
              bots={state.bots}
              unread={state.inboxUnread}
              needs={state.needs.length}
              revision={state.inboxSeq}
              offline={link !== "open"}
              onBack={() => open(null)}
              onRead={readInbox}
              onOpen={(item) => open(item.bot, false, item.tab, false, item.id)}
            />
          </Suspense>
        ) : page === "/library" ? (
          <Suspense fallback={loading}>
            <Library sync={state.library} onSync={(sync) => dispatch({ kind: "frame", frame: { t: "library", sync } })} onBack={() => open(null)} />
          </Suspense>
        ) : page ? (
          <Suspense fallback={loading}>
            <SettingsPage key={page} path={page} notifications={notifications} seq={state.infoSeq["*"]} offline={link !== "open"} bots={state.bots} computers={state.computers} onForget={(id) => linkRef.current?.send({ t: "forget-computer", id })} onBack={() => open(null)} />
          </Suspense>
        ) : bot && chat ? (
          <Suspense fallback={loading}>
            {tab ? (
              <Chat
                key={bot.id}
                {...chat}
                tab={tab}
                running={runningCount(state, bot.id)}
                commands={state.commands[bot.id] ?? []}
                infoSeq={state.infoSeq[bot.id]}
                catalogs={state.catalogs[bot.id] ?? {}}
                {...conversationOf(state, tab.id)}
                pending={state.pending.filter((p) => (p.tab ?? mainTabOf(p.bot)) === tab.id)}
                live={liveTurn(state, tab.id)}
                unread={unreadBy(state, tab.id)}
                onRename={(title) => tabFrame({ t: "tab", op: "rename", bot: bot.id, tab: tab.id, title })}
                targetMessage={place?.message}
                onModel={(model, effort, harness) => pickModel(bot, tab, model, effort, harness)}
                onView={(view) => showView(bot.id, tab.id, view)}
                notice={notice?.tab === tab.id ? notice.text : null}
                onNotice={() => setNotice(null)}
                onWake={() => linkRef.current?.send({ t: "focus", bot: bot.id, tab: tab.id, here: true, composing: true })}
                onSend={sendHere}
                onResend={(p) => send(p.bot, p.tab ?? mainTabOf(p.bot), p.text, p.attachments ?? [], p.clientId)}
                onDiscard={(p) => dispatch({ kind: "discard", clientId: p.clientId })}
                onRetry={() => linkRef.current?.send({ t: "retry", bot: bot.id })}
                onStop={stopHere}
                onSendNow={() => linkRef.current?.send({ t: "send-now", bot: bot.id, tab: tab.id })}
                onOlder={() => older(bot.id, tab.id)}
              />
            ) : wanted && link !== "offline" ? loading : (
              <Chat key={bot.id} {...chat} tab={null} />
            )}
          </Suspense>
        ) : !narrow && loaded && state.seq !== null && state.bots.length === 0 ? (
          <NoBots onMake={startMaking} />
        ) : (
          loading
        )}
      </main>
      {macApp && <LendNetwork app={macApp} open={mac?.asked === false && setup.done === true} />}
      {making !== null && (
        <Suspense fallback={null}>
          <NewBot open={making && !locked} offline={link !== "open"} avatarSeeds={state.bots.map((b) => b.avatarSeed)} onClose={() => setMaking(false)} onMake={make} />
        </Suspense>
      )}
      {chatting && bot && (showInfo || (infoStays && wide)) && (
        <aside className="info-pane" data-glide={wide ? "from-right" : undefined} data-leaving={!showInfo || undefined} inert={!showInfo}>
          <Suspense fallback={loading}>
            <BotPanel
              key={bot.id}
              bot={bot}
              seq={state.infoSeq[bot.id]}
              working={openTabs(state, bot.id).some((tab) => tab.running || tab.view === "terminal" || tab.view === "returning")}
              offline={link !== "open"}
              wide={wide}
              onBack={() => toggleInfo(bot.id)}
              onOpenSession={chat!.onOpenSession}
              onHarness={(harness) => linkRef.current?.send({ t: "harness", bot: bot.id, harness }) ?? false}
              onAvatar={(image) => linkRef.current?.send({ t: "avatar", bot: bot.id, image }) ?? false}
              onDelete={() => linkRef.current?.send({ t: "delete", bot: bot.id })}
            />
          </Suspense>
        </aside>
      )}
      {chatting && bot && tab && (watching || (screenStays && roomy)) && (
        <aside className="info-pane screen-pane" data-glide={roomy ? "from-right" : undefined} data-leaving={!watching || undefined} inert={!watching}>
          <Suspense fallback={loading}>
            <Screen
              key={bot.id}
              bot={bot}
              working={liveTurn(state, tab.id) !== null}
              offline={link !== "open"}
              question={screenBeside ? null : openQuestion(state, tab.id)}
              lender={state.computers.find(({ lends }) => lends.includes("network"))?.name ?? null}
              beside={roomy}
              full={screenFull}
              onFull={() => setScreenFull(!screenFull)}
              onStop={stopHere}
              onAnswer={(text) => sendHere(text, [])}
              onClose={toggleScreen}
            />
          </Suspense>
        </aside>
      )}
    </Shell>
  );
}

/** A null tab uses this device’s selection for the bot. */
interface Place {
  bot: string;
  tab: string | null;
  message?: number;
  /** The bot's info instead of its chat, on a screen too narrow for both. */
  info: boolean;
  /** The bot's own screen, beside the chat or in its place. */
  screen: boolean;
}

function pageInPath(): SettingsPath | "/library" | "/inbox" | null {
  const path = location.pathname;
  if (path.startsWith("/library")) return "/library";
  if (/^\/bots\/[^/]+\/inbox(?:\/info)?$/.test(path)) return "/inbox";
  return path === "/settings" || path === "/billing" || path === "/inbox" ? path : null;
}

function placeInPath(): Place | null {
  const m = /^\/bots\/([^/]+)(?:\/tabs\/([^/]+))?(\/info|\/screen)?$/.exec(location.pathname);
  if (!m) return null;
  const message = m[2] ? Number(new URLSearchParams(location.search).get("message")) : 0;
  return { bot: decodeURIComponent(m[1]!), tab: m[2] ? decodeURIComponent(m[2]) : null, info: m[3] === "/info", screen: m[3] === "/screen",
    message: Number.isSafeInteger(message) && message > 0 ? message : undefined };
}

const WIDE = "(min-width: 1100px)";
/** Wide enough for the bot's screen beside the conversation. */
const ROOMY = "(min-width: 1280px)";

/** Whether bots, the conversation, and the bot's info fit side by side. */
function useWide(): boolean {
  return useMedia(WIDE);
}

/** Whether the screen shows one column at a time. */
function useNarrow(): boolean {
  return useMedia("(max-width: 767px)");
}

function subscribeFocus(changed: () => void) {
  document.addEventListener("visibilitychange", changed);
  window.addEventListener("focus", changed);
  window.addEventListener("blur", changed);
  return () => {
    document.removeEventListener("visibilitychange", changed);
    window.removeEventListener("focus", changed);
    window.removeEventListener("blur", changed);
  };
}

function windowFocused() {
  return document.visibilityState === "visible" && document.hasFocus();
}

function useWindowFocus() {
  return useSyncExternalStore(subscribeFocus, windowFocused);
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
  return `${at}${place.screen ? "/screen" : place.info ? "/info" : ""}${place.message ? `?message=${place.message}` : ""}`;
}

/** What a tab with no conversation yet runs on: the bot's agent and default model, with the effort last picked for it. */
function defaultChoice(bot: BotView | undefined): Pick<TabView, "model" | "effort" | "harness"> {
  const model = bot?.model ?? null;
  return { model, effort: bot?.efforts[model ?? DEFAULT_MODEL] ?? null, harness: bot?.harness ?? "claude" };
}

