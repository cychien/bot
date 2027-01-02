import { Tabs } from "@base-ui/react/tabs";
import {
  ArrowDown02Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  BubbleChatAddIcon,
  Cancel01Icon,
  Clock01Icon,
  GitPullRequestIcon,
  CursorInWindowIcon, ComputerTerminal01Icon,
  HistoryIcon,
  InformationCircleIcon,
  MoreHorizontalIcon,
  PencilEdit02Icon,
  PlusIcon,
} from "@hugeicons/core-free-icons";
import { Fragment, type Ref, Suspense, lazy, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LARGE_UPLOADS, SMALL_FILE_MAX_BYTES, type AttachmentRef, type BotMention, type BotView, type Need, type Catalogs, type Command, type MessageRun, type MessageView, type TabView, type TurnView, TAB_TITLE_LIMIT, attachmentProblem } from "../../src/clientwire";
import { inlineSkills } from "../../src/skillCommands";
import { MessageInput, OwnerText } from "./CommandText";
import { POSITION_LABEL, type PositionShare } from "../../src/position";
import { Sharing, chooseAttachment } from "./Sharing";
import { MentionBots } from "./Mention";
import { TaskResult } from "./TaskResult";
import { type ComposerCommand, commandSummary, composerCommands, groupedSuggestions } from "./commands";
import { ConversationScroll, atBottom } from "./conversationScroll";
import { HeldPlace } from "./heldPlace";
import { SendButton, StopButton } from "./SendButton";
import { SessionHistory } from "./SessionHistory";
import { RING_AGAIN_MS } from "../../src/model";
import type { HarnessId } from "../../src/wire";
import { pastedFile, preview } from "./longText";
import { part } from "./part";
import { seedOf } from "./botLook";
import { Bubble, BotTurn, useLingeringTurn } from "./BotTurn";
import { stillness } from "./bubbleMotion";
import { BotFiles } from "./MessageText";
import { Attachments, FilePreviews } from "./FilePreview";
import { ModelPicker } from "./ModelPicker";
import type { Settings } from "../../src/config";
import type { OpenedAutomation } from "./AutomationDialog";
import type { useNotifications } from "./notifications";
import { NotifyOffer } from "./NotifyOffer";
import { clearDraft, editDraft, isWritten, useDraft } from "./drafts";
import { useBotsChrome } from "./macApp";
import { botSuggestions, moveMentions } from "./mentions";
import { modelCommand } from "./models";
import { botInfo, chatHistory, composerOffers } from "./api";
import { cardLine } from "../../src/catalog";
import { BUILT_IN } from "../../src/abilityFormat";
import type { ComposerOffers } from "../../src/abilities";
import type { CardHost, CardProps } from "./Cards";
import type { LinkState } from "./socket";
import { isHeld, progressOf } from "./progress";
import type { BotStatus } from "./botStatus";
import { stoneLife } from "./stoneLife";
import { timeline } from "./timeline";
import { type Session, SessionIcon, tabName } from "./SessionMark";
import { BotFace } from "./ui/avatar";
import { Banner } from "./ui/banner";
import { AddButton, Button, IconButton } from "./ui/button";
import { cx } from "./ui/cx";
import { Dialog } from "./ui/dialog";
import { Input } from "./ui/field";
import { isTouch, useNarrow } from "./ui/media";
import { Icon } from "./ui/icon";
import { Menu, MenuItem } from "./ui/menu";
import { CLOSE_MS, Fold, useJoining, useLasting, useLinger } from "./ui/motion";
import { BarButton } from "./ui/page";
import { List, Row } from "./ui/panel";
import { Spinner } from "./ui/spinner";
import { TextAction } from "./ui/textAction";
import { type Live, type Pending, conversationStarted, visibleInChat } from "./store";
import { type Upload, fileSize, newUpload, uploadFile } from "./uploads";
import { useLinkLost } from "./useLinkLost";
import { WaitLine } from "./Waits";
import { WorktreeLine } from "./Worktrees";

interface SessionProps {
  bot: BotView;
  doing: BotStatus["kind"] | undefined;
  /** The tabs this device has open for the bot. */
  tabs: Session[];
  /** The bot's sessions, the last used first. */
  recent: Session[];
  /** What History has to say of the sessions out of view. */
  elsewhere: "needs" | "unread" | null;
  /** What this device knows of a session the server listed. */
  sessionOf: (tab: TabView) => Session;
  onOpenTab: (id: string) => void;
  onOpenSession: (tab: TabView, message?: number) => void;
  onReadSession: (tab: TabView) => void;
  onNewTab: () => void;
  link: LinkState;
  onBack: () => void;
  info: boolean;
  onInfo: () => void;
  /** Whether the bot's screen is open. */
  screen: boolean;
  onScreen: () => void;
  onBilling: () => void;
}

interface Props extends SessionProps {
  bots: BotView[];
  needs: Need[];
  onOpenTask: (bot: string, tab: string) => void;
  tab: TabView;
  /** How many of the bot's tabs run now. */
  running: number;
  commands: Command[];
  infoSeq: number | undefined;
  /** The models each agent on the bot's machine offers; an agent's are missing until it said. */
  catalogs: Catalogs;
  messages: MessageView[];
  pending: Pending[];
  live: Live | null;
  /** The turns of the owner's messages that the running one has not read. */
  unread: ReadonlyMap<string, TurnView>;
  complete: boolean;
  onRename: (title: string) => void;
  onCloseTab: (tab: TabView) => void;
  targetMessage?: number;
  onModel: (model: string, effort: string | null, harness: HarnessId) => void;
  /** Open the tab's conversation in a terminal, or bring it back to the chat. */
  onView: (view: "chat" | "terminal") => void;
  notifications: ReturnType<typeof useNotifications>;
  /** Why the terminal did not open, until dismissed. */
  notice: string | null;
  onNotice: () => void;
  onWake: () => void;
  onSend: (text: string, attachments: AttachmentRef[], mentions?: BotMention[], position?: PositionShare) => void;
  onResend: (pending: Pending) => void;
  onDiscard: (pending: Pending) => void;
  onStop: () => void;
  /** The running turn reads what it has not read now, or ends for it. */
  onSendNow: () => void;
  onRetry: (turn?: string) => void;
  /** Whether the earlier messages came. They are put in once `ready` resolves. */
  onOlder: (ready: () => Promise<void>) => Promise<boolean>;
}

interface HeaderProps extends SessionProps {
  onHistory: () => void;
}

const CHAT = "chat @container/chat flex h-full min-h-0 flex-col font-sans text-15 text-ink antialiased";

export function Chat(props: Props | (SessionProps & { tab: null })) {
  const [browsing, setBrowsing] = useState(false);
  const onHistory = () => setBrowsing(true);
  return (
    <>
      {props.tab ? <OpenSession {...props} onHistory={onHistory} /> : <SessionPicker {...props} onHistory={onHistory} />}
      <SessionHistory
        open={browsing}
        onOpenChange={setBrowsing}
        bot={props.bot.id}
        offline={props.link !== "open"}
        isOpen={(id) => props.tabs.some(({ tab }) => tab.id === id)}
        sessionOf={props.sessionOf}
        onOpenSession={props.onOpenSession}
        onReadSession={props.onReadSession}
      />
    </>
  );
}

function OpenSession(props: Props & HeaderProps) {
  const { bot, tab, onOpenTab } = props;
  const attachmentPicker = useRef<HTMLInputElement>(null);
  const narrow = useNarrow();
  return (
    <Tabs.Root render={<section />} className={CHAT} aria-label={`Chat with ${bot.name}`} value={tab.id} onValueChange={onOpenTab}>
      <ChatHeader {...props} session={tabName(tab)}>
        {!narrow && <SessionTabs {...props} />}
        <SessionActions key={tab.id} {...props} />
      </ChatHeader>
      <Tabs.Panel key={tab.id} value={tab.id} data-glide={tab.view === "terminal" ? undefined : "thread"} className="flex min-h-0 flex-1">
        <MentionBots value={props.bots}>
          <Sharing value={{ picker: attachmentPicker, send: position => props.onSend(POSITION_LABEL, [], undefined, position) }}>
            <FilePreviews><Conversation {...props} /></FilePreviews>
          </Sharing>
        </MentionBots>
      </Tabs.Panel>
    </Tabs.Root>
  );
}

function ChatHeader({ bot, doing, session, onBack, onInfo, children }: SessionProps & { session?: string; children: React.ReactNode }) {
  if (useNarrow()) {
    return (
      <header className="flex shrink-0 items-center gap-2 px-4 pt-[calc(--spacing(1.5)+var(--inset-top))] pb-1.5">
        <BarButton icon={ArrowLeft01Icon} label="All bots" onClick={onBack} />
        <button type="button" title="Bot info" onClick={onInfo} className="mr-auto flex min-w-0 items-center gap-2.5 rounded-xl border-0 bg-transparent p-0 text-left outline-none focus-visible:shadow-focus active:opacity-50">
          <span className="grid size-9 shrink-0 rounded-[10px]"><BotFace seed={seedOf(bot)} image={bot.avatar} variant="icon" life={stoneLife(bot, doing)} /></span>
          <span className="grid min-w-0">
            <span className="truncate text-16 leading-[1.2] font-semibold">{bot.name}</span>
            {session && <span className="truncate text-12 leading-[1.3] text-ink-3">{session}</span>}
          </span>
        </button>
        {children}
      </header>
    );
  }
  return (
    <header className="flex shrink-0 items-center gap-x-1 pt-[var(--inset-top)] pr-2.5 pl-[var(--chat-inset,10px)] [--under:var(--color-surface)]">
      <div data-glide="left" className="mr-1 flex h-10 min-w-0 max-w-[min(32%,200px)] shrink-0 items-center">
        <button
          type="button"
          title="Bot info"
          onClick={onInfo}
          className="flex h-7 min-w-0 items-center gap-1.75 rounded-md border-0 bg-transparent px-2 py-0 text-left text-14 outline-none hover:bg-hover focus-visible:shadow-focus"
        >
          <span className="grid size-5 shrink-0 rounded-sm"><BotFace seed={seedOf(bot)} image={bot.avatar} variant="icon" life={stoneLife(bot, doing)} /></span>
          <span className="truncate font-semibold tracking-[-0.01em] @max-[540px]/chat:sr-only">{bot.name}</span>
        </button>
      </div>
      {children}
    </header>
  );
}

/** What a chat's header ends in: on a phone, one capsule. */
const ACTIONS = "ml-auto flex shrink-0 items-center gap-0.5 max-md:glass max-md:rounded-full max-md:p-1 max-md:pointer-coarse:gap-1 max-md:[&_button]:text-ink";

const ELSEWHERE = {
  needs: { label: "History, needs you", color: "bg-attn" },
  unread: { label: "History, new reply", color: "bg-ok" },
};

function HistoryButton({ elsewhere, onHistory }: Pick<HeaderProps, "elsewhere" | "onHistory">) {
  const news = elsewhere && ELSEWHERE[elsewhere];
  return (
    <span className="relative grid">
      <IconButton icon={HistoryIcon} label={news ? news.label : "History"} onClick={onHistory} />
      {news && <span aria-hidden="true" className={cx("pointer-events-none absolute right-0.5 bottom-0.5 size-1.75 pointer-coarse:right-1.25 pointer-coarse:bottom-1.25 pointer-coarse:size-2.5 rounded-full shadow-[0_0_0_1.5px_var(--under,white)]", news.color)} />}
    </span>
  );
}

/** How many sessions the picker offers; History has the rest. */
const PICKER_SESSIONS = 5;

function SessionPicker(props: HeaderProps) {
  const { bot, doing, recent, onOpenTab, onNewTab, onHistory, link } = props;
  const empty = recent.length === 0;
  return (
    <section className={CHAT} aria-label={`Chat with ${bot.name}`}>
      <ChatHeader {...props}>
        <div data-glide="left" className={ACTIONS}>
          <HistoryButton {...props} />
          <IconButton icon={InformationCircleIcon} label="Bot info" aria-pressed={props.info} onClick={props.onInfo} />
        </div>
      </ChatHeader>
      <div data-glide="center" className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-10">
        <div className="m-auto flex w-full max-w-95 flex-col items-center gap-4">
          <div className="flex flex-col items-center gap-4.5">
            <BotFace seed={seedOf(bot)} image={bot.avatar} variant="illustration" life={stoneLife(bot, doing)} lively />
            <h2 className="m-0 text-18 font-semibold tracking-[-0.01em]">{empty ? "No sessions yet" : "Open a session"}</h2>
          </div>
          {!empty && (
            <div className="w-full">
              <List>
                {recent.slice(0, PICKER_SESSIONS).map(({ tab, mark }) => (
                  <Row
                    key={tab.id}
                    lead={<SessionIcon mark={mark} />}
                    title={tabName(tab)}
                    onClick={() => onOpenTab(tab.id)}
                  />
                ))}
              </List>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button icon={PlusIcon} variant={empty ? "primary" : "secondary"} onClick={onNewTab} disabled={link !== "open" || bot.state === "deleting"}>
              New session
            </Button>
            {recent.length > PICKER_SESSIONS && <Button icon={HistoryIcon} variant="ghost" onClick={onHistory}>History</Button>}
          </div>
        </div>
      </div>
    </section>
  );
}

/** A tab's name makes way for the button that closes it, without moving. */
const UNDER_CLOSE = "group-hover/tab:mask-[linear-gradient(to_left,transparent_14px,black_28px)] pointer-coarse:group-has-aria-selected/tab:mask-[linear-gradient(to_left,transparent_14px,black_28px)]";

function SessionTabs({ bot, tab: current, tabs: visible, onNewTab, onCloseTab, link }: Props) {
  const disabled = link !== "open" || bot.state === "deleting";
  const rail = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const container = rail.current!;
    const tabs = list.current!;
    const showCurrent = () => {
      tabs.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    showCurrent();
    const observer = new ResizeObserver(showCurrent);
    observer.observe(container);
    observer.observe(tabs);
    return () => observer.disconnect();
  }, [current.id]);

  return (
    <div data-glide="left" className="flex h-10 min-w-0 items-center gap-1">
      <div ref={rail} className="session-tabs min-w-0 scroll-px-6 overflow-x-auto overscroll-x-contain px-px py-1.5 [scrollbar-width:none]">
        <Tabs.List ref={list} aria-label="Sessions" className="flex gap-0.5">
          {visible.map(({ tab, mark }) => (
            <div key={tab.id} role="presentation" className={cx("group/tab relative flex h-7 min-w-18 max-w-56 shrink-999 rounded-md hover:bg-hover has-aria-selected:shrink-1 has-aria-selected:bg-white has-aria-selected:shadow-chosen has-aria-selected:[--under:white]", visible.length > 3 && "has-aria-selected:min-w-30")}>
              <Tabs.Tab
                value={tab.id}
                title={tabName(tab)}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.75 rounded-[inherit] border-0 bg-transparent px-2.5 py-0 text-left text-13 text-ink-2 outline-none focus-visible:shadow-focus aria-selected:font-medium aria-selected:text-ink"
              >
                <SessionIcon mark={mark} size={14} />
                <span className={cx("min-w-0 flex-1 truncate", UNDER_CLOSE)}>{tabName(tab)}</span>
              </Tabs.Tab>
              <button
                type="button"
                aria-label={`Close ${tabName(tab)}`}
                title="Close tab"
                tabIndex={tab.id === current.id ? 0 : -1}
                onClick={() => onCloseTab(tab)}
                className="pointer-events-none absolute top-1/2 right-1.25 grid size-4.5 -translate-y-1/2 place-items-center rounded-[5px] border-0 bg-transparent p-0 text-ink-3 opacity-0 outline-none after:absolute after:-inset-1 group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 pointer-coarse:group-has-aria-selected/tab:pointer-events-auto pointer-coarse:group-has-aria-selected/tab:opacity-100 hover:bg-hover hover:text-ink focus-visible:opacity-100 focus-visible:shadow-focus"
              >
                <Icon icon={Cancel01Icon} size={13} />
              </button>
            </div>
          ))}
        </Tabs.List>
      </div>
      <AddButton size="sm" label="New session" onClick={onNewTab} disabled={disabled} />
    </div>
  );
}

function SessionActions(props: Props & HeaderProps) {
  const { bot, tab } = props;
  const busy = props.live !== null;
  const offline = props.link !== "open";
  const screenable = props.screen || (!offline && bot.state === "ready");
  const inTerminal = tab.view === "terminal";
  const terminal = {
    label: inTerminal ? "Back to chat" : "Open in terminal",
    toggle: () => props.onView(inTerminal ? "chat" : "terminal"),
    disabled: offline || bot.state !== "ready" || tab.view === "returning" || (!inTerminal && busy),
  };
  /** On a phone, and beside the screen, what is used least moves from the row to the menu. */
  const folded = props.screen ? { button: "hidden" } : { button: "max-[540px]:hidden", item: "min-[541px]:hidden" };
  const [renaming, setRenaming] = useState<string | null>(null);
  const narrow = useNarrow();
  return (
    <>
      <div data-glide="left" className={ACTIONS}>
        {narrow && <IconButton icon={BubbleChatAddIcon} label="New session" onClick={props.onNewTab} disabled={offline || bot.state === "deleting"} />}
        {narrow && <HistoryButton {...props} />}
        <Menu align="end" width={210} trigger={<IconButton icon={MoreHorizontalIcon} iconSize={22} label="Session actions" />}>
          <MenuItem icon={PencilEdit02Icon} onSelect={() => setRenaming(tab.title)} disabled={offline}>Rename session</MenuItem>
          <div className="min-[541px]:hidden"><MenuItem icon={CursorInWindowIcon} onSelect={props.onScreen} disabled={!screenable}>Open computer</MenuItem></div>
          <div className={folded.item}>
            <MenuItem icon={ComputerTerminal01Icon} onSelect={terminal.toggle} disabled={terminal.disabled}>{terminal.label}</MenuItem>
            <MenuItem icon={InformationCircleIcon} onSelect={props.onInfo}>Bot info</MenuItem>
          </div>
        </Menu>
        {!narrow && <HistoryButton {...props} />}
        <IconButton icon={CursorInWindowIcon} label={props.screen ? "Close computer" : "Open computer"} aria-pressed={props.screen} onClick={props.onScreen} disabled={!screenable} className="max-[540px]:hidden" />
        <IconButton icon={ComputerTerminal01Icon} label={terminal.label} aria-pressed={inTerminal} onClick={terminal.toggle} disabled={terminal.disabled} className={folded.button} />
        <IconButton icon={InformationCircleIcon} label="Bot info" aria-pressed={props.info} onClick={props.onInfo} className={folded.button} />
      </div>
      <Dialog
        open={renaming !== null}
        onOpenChange={(open) => !open && setRenaming(null)}
        title="Rename session"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRenaming(null)}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" form="rename-tab" disabled={!renaming?.trim()}>
              Rename
            </Button>
          </>
        }
      >
        <form
          id="rename-tab"
          onSubmit={(e) => {
            e.preventDefault();
            if (renaming?.trim()) props.onRename(renaming.trim());
            setRenaming(null);
          }}
        >
          <Input value={renaming ?? ""} maxLength={TAB_TITLE_LIMIT} onChange={(e) => setRenaming(e.target.value)} name="title" aria-label="Session name" autoFocus />
        </form>
      </Dialog>
    </>
  );
}

function updateScrollFade(el: HTMLDivElement) {
  const bottom = el.scrollHeight - el.clientHeight - el.scrollTop;
  const fade = (distance: number) => `${Math.max(0, Math.min(28, distance))}px`;
  el.style.setProperty("--fade-top", fade(el.scrollTop));
  el.style.setProperty("--fade-bottom", fade(bottom));
}

function followConversation(el: HTMLDivElement, reading: Element | null) {
  if (!reading || !el.contains(reading)) {
    el.scrollTop = el.scrollHeight;
    return;
  }
  // Keep the disclosure in view while its transcript loads.
  const offset = reading.getBoundingClientRect().top - el.getBoundingClientRect().top;
  el.scrollTop += Math.max(0, offset - el.clientHeight / 3);
}

function useEarlierMessage({ bot, tab, targetMessage: id, messages, complete, link }: Props) {
  const [result, setResult] = useState<{ id: number; message: MessageView | null }>();
  const missing = id !== undefined && (messages.length > 0 || complete) && !messages.some(m => m.id === id);
  useEffect(() => {
    if (!missing || !id || link !== "open") return;
    let active = true;
    chatHistory(bot.id, tab.id, 1, id + 1).then(({ messages }) => {
      const message = messages[0];
      if (active) setResult({ id, message: message?.id === id && visibleInChat(message) ? message : null });
    }).catch(() => { if (active) setResult({ id, message: null }); });
    return () => { active = false; };
  }, [bot.id, tab.id, id, missing, link]);
  return missing && result?.id === id ? result.message : undefined;
}

/** Turns that the owner asked for in the chat, or that work left running for them began. */
const ASKED = /^(c|own):/;

/** How far down a finger drags the conversation before that puts the keyboard away. */
const PUT_AWAY_PX = 40;

const MOST_JOINING = 3;

function Conversation(props: Props) {
  const { bot, tab, messages, pending, live, link, onSend } = props;
  const showChrome = useBotsChrome(bot.id);
  const earlier = useEarlierMessage(props);
  const target = useRef<HTMLDivElement>(null);
  const located = useRef<number | undefined>(undefined);
  const writing = useLingeringTurn(live, (turn) => messages.some((m) => m.role === "bot" && m.turn === turn));
  const written = useMemo(() => (writing ? timeline(writing.steps, writing).length : 0), [writing?.steps, writing?.draft]);
  const models = props.catalogs[tab.harness] ?? [];
  const scroller = useRef<HTMLDivElement>(null);
  /** Where a finger on the chat came down, and where it is now. */
  const finger = useRef<{ from: number; at: number } | null>(null);
  const top = useRef<HTMLDivElement>(null);
  const scroll = useRef(new ConversationScroll(isTouch()));
  const place = useRef(new HeldPlace());
  const send = useCallback((text: string, attachments: AttachmentRef[], mentions?: BotMention[]) => {
    scroll.current.following = true;
    onSend(text, attachments, mentions);
  }, [onSend]);
  const answer = useCallback((text: string) => send(text, []), [send]);
  const [automation, setAutomation] = useState<(OpenedAutomation & { info: Settings }) | null>(null);
  const openAutomation = useCallback(async (key: string) => {
    const [info] = await Promise.all([botInfo(bot.id), ChatAutomation.ahead()]);
    const routine = info.items.find((i) => i.kind === "automation" && i.key === key);
    if (routine?.kind !== "automation") throw new Error("This automation was removed.");
    setAutomation({ routine, info });
  }, [bot.id]);
  const reading = useRef<Element | null>(null);
  const drawnTo = useRef<number | null>(null);
  const [heldBefore] = useState(() => new Set([live?.turn.id, ...pending.map((p) => p.clientId)]));
  const [newContent, setNewContent] = useState(false);
  const [older, setOlder] = useState<"idle" | "loading" | "failed">("idle");

  const busy = live !== null;
  const lastWake = useRef(0);
  useEffect(() => {
    if (bot.online) lastWake.current = 0;
  }, [bot.online]);

  function composing() {
    if (bot.paused || bot.waiting !== undefined || bot.queued || bot.state !== "ready" || busy || link !== "open" || document.hidden) return;
    const now = Date.now();
    if (now - lastWake.current < (bot.online ? 5_000 : RING_AGAIN_MS)) return;
    lastWake.current = now;
    props.onWake();
  }

  const terminal = tab.view === "terminal" && !!tab.ticket;
  const worktree = bot.worktrees?.find((w) => w.tab === tab.id);
  const teammates = useMemo(() => props.bots.filter(b => b.id !== bot.id && b.state === "ready"), [props.bots, bot.id]);
  const actions = useComposerOffers(bot.id, props.infoSeq);
  const commands = useMemo(() => composerCommands(props.commands, actions), [props.commands, actions]);
  const skills = useMemo(() => inlineSkills(actions), [actions]);
  const [picking, setPicking] = useState(false);
  const offline = link !== "open";
  const lost = useLinkLost(bot);
  const canContinue = !offline && !busy && !tab.running && !tab.queued && !tab.view && bot.state === "ready";
  const continueNative = useCallback(() => props.onView("terminal"), [props.onView]);
  const making = bot.state === "making";
  const unloaded = bot.state === "ready" && messages.length === 0 && !props.complete && pending.length === 0 && !busy;
  const empty = !unloaded && bot.state !== "failed" && !props.targetMessage && !conversationStarted(messages) && pending.length === 0 && !busy;

  /** `/model` and `/effort` act here, as in Claude Code, so the Desk knows the model the tab runs on. */
  function command(text: string): Handled | null {
    const asked = modelCommand(text, models, tab, bot.efforts);
    if (asked === null) return null;
    if (offline) return { problem: "You’re offline. Change the model once you’re back." };
    if (asked.kind === "pick") setPicking(true);
    else props.onModel(asked.model, asked.effort, tab.harness);
    return { problem: null };
  }

  /** Safari takes back a scroll that is set under a finger. */
  const untouched = useCallback(() => new Promise<void>((resolve) => {
    if (!finger.current) return resolve();
    for (const lifted of ["touchend", "touchcancel"]) scroller.current?.addEventListener(lifted, () => resolve(), { once: true });
  }), []);

  const jumpToLatest = useCallback(() => {
    scroll.current.following = true;
    place.current.release();
    reading.current = null;
    setNewContent(false);
    const el = scroller.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    scroll.current.measure(el);
  }, []);

  function follow(el: HTMLDivElement) {
    followConversation(el, reading.current);
    if (reading.current && !atBottom(el)) scroll.current.following = false;
  }

  const latest = messages.at(-1);
  const asked = live && ASKED.test(live.turn.id) ? messages.findLast((m) => m.role === "owner")?.at : undefined;
  const latestConversationMessage = messages.findLast((m) => (m.role === "bot" && !m.run) || m.role === "owner");
  useLayoutEffect(() => {
    if (!scroll.current.following && latest?.role && latest.role !== "owner") setNewContent(true);
  }, [latest?.id, latest?.role, latest?.text]);

  useLayoutEffect(() => {
    if (!scroll.current.following && written) setNewContent(true);
  }, [written]);

  useLayoutEffect(() => {
    if (scroll.current.following) jumpToLatest();
  }, [jumpToLatest, latest?.id, live?.turn.id, pending.length]);

  useLayoutEffect(() => {
    const box = scroller.current;
    const row = target.current;
    if (!box || !row || located.current === props.targetMessage) return;
    located.current = props.targetMessage;
    row.scrollIntoView({ block: row.offsetHeight > box.clientHeight ? "start" : "center" });
    scroll.current.following = atBottom(box);
    scroll.current.measure(box);
    place.current.take(box);
    if (!row.querySelector(".card") && !stillness()) {
      row.animate(["rgb(244 197 57 / 18%)", "rgb(244 197 57 / 0%)"].map((color) => ({ backgroundColor: color, boxShadow: `0 0 0 8px ${color}`, borderRadius: "8px" })), { duration: 1600 });
    }
  }, [props.targetMessage, messages, earlier]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (scroll.current.following) follow(el);
      if (scroll.current.following) place.current.release();
      else place.current.restore(el);
      if (!scroll.current.following && atBottom(el)) jumpToLatest();
      scroll.current.measure(el);
      updateScrollFade(el);
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [jumpToLatest]);

  useEffect(() => {
    if (!offline) setOlder((now) => (now === "failed" ? "idle" : now));
  }, [offline]);

  useEffect(() => {
    const el = top.current;
    if (!el || props.complete || older !== "idle") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      setOlder("loading");
      void props.onOlder(untouched).then((came) => setOlder(came ? "idle" : "failed"));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [props, older]);

  const loadAgain = <button type="button" className="card-link reach [--reach:12px]" onClick={() => setOlder("idle")}>Try again</button>;

  const byId = new Map(messages.map((m) => [m.id, m]));
  const mentionsByTurn = new Map<string, BotMention[]>();
  for (const m of messages) if (m.turn && m.mentions?.length) mentionsByTurn.set(m.turn, m.mentions);
  const inTurns = new Set([...messages.map((m) => m.process), writing].flatMap((turn) => turn?.steps.flatMap((step) => (step.kind === "message" ? [step.id] : [])) ?? []));
  const coming = messages.filter((m) => drawnTo.current !== null && m.id > drawnTo.current).length;
  /** Whether a message comes while the conversation is on screen. Many at once are what this device had missed. */
  const joins = (m: MessageView) => coming <= MOST_JOINING && drawnTo.current !== null && m.id > drawnTo.current;
  useLayoutEffect(() => {
    if (!unloaded) drawnTo.current = messages.at(-1)?.id ?? 0;
  }, [unloaded, messages]);
  // A sent message and a finished turn keep the row they began in, so neither is drawn anew when it is saved.
  const drawn = new Set<string>();
  const unread = link === "offline" ? undefined : messages.findLast((m) => m.role === "owner" && m.turn !== null && props.unread.has(m.turn));
  const within = (id: number) => {
    const m = byId.get(id);
    return m && row(m, undefined, true);
  };
  function row(m: MessageView, before?: MessageView, inTurn = false) {
    if (m.connectionNotice && m.id !== props.targetMessage && (!bot.unreachable || m.id !== latest?.id)) return null;
    const turn = m.role === "bot" && m.turn && !drawn.has(m.turn) ? m.turn : null;
    if (turn) drawn.add(turn);
    const key = turn ? `turn:${turn}` : m.clientId ?? m.id;
    const mentions = m.turn ? mentionsByTurn.get(m.turn) : undefined;
    const task = m.task;
    const lastReply = m.id === latestConversationMessage?.id;
    const current = canContinue && lastReply;
    const retry = current && m.outcome?.recovery === "available" && !bot.paused && !pending.length ? m.turn : null;
    const resumed = m.outcome?.recovery && m.outcome.kind !== "stopped" && (!lastReply || (busy && m.outcome.recovery === "available"));
    const outcome = resumed ? null : m.outcome;
    const isTarget = m.id === props.targetMessage;
    const anchor = isTarget ? target : undefined;
    const drawnRow =
      task ? (
        <TaskResult
          key={key}
          anchor={anchor}
          message={m}
          mention={mentions?.find(tag => tag.bot === task.bot)}
          bot={props.bots.find(b => b.id === task.bot)}
          needs={props.needs.some(n => n.tab === task.tab)}
          onOpen={props.onOpenTask}
        />
      ) : m.role === "bot" ? (
        <BotTurn
          key={key} anchor={anchor} joining={joins(m)} turn={m.turn} mentions={mentions} bot={bot.name} process={m.process}
          reply={m.text} files={m.attachments} outcome={outcome}
          message={m.process?.steps.some((step) => step.kind === "message") ? within : undefined}
          onRetry={retry ? () => props.onRetry(retry) : undefined}
          onContinueNative={current && (m.outcome?.kind === "native-required" || m.outcome?.nativeUnavailable) ? continueNative : undefined}
        />
      ) : m.role === "owner" ? (
        <OwnerMessage key={key} anchor={anchor} joining={joins(m)} text={m.text} attachments={m.attachments} skills={skills} mentions={m.mentions} unread={m === unread ? { by: bot.name, sendNow: props.unread.get(m.turn!)?.sendNow, later: live?.turn.readsNothing } : undefined} offline={offline} onSendNow={m === unread ? props.onSendNow : undefined} />
      ) : (
        <Message key={key} anchor={anchor} joining={joins(m)} inTurn={inTurn} message={m} said={m.card?.ability === BUILT_IN ? saidAfter(m, messages, pending) : null} onAnswer={answer} onScreen={props.screen ? null : props.onScreen} onChrome={showChrome} onAutomation={openAutomation} offline={offline} active={!m.card || m.card.ability === BUILT_IN || actions.active.includes(m.card.ability)} />
      );
    const beginsRun = m.run && m.run.tab !== before?.run?.tab;
    const endsEarlier = isTarget && earlier && messages.length > 0;
    if (!beginsRun && !endsEarlier) return drawnRow;
    // No element may stand around a row: its corners go by the rows beside it.
    return (
      <Fragment key={key}>
        {beginsRun && <RunLink run={m.run!} onOpen={() => props.onOpenTab(m.run!.tab)} />}
        {drawnRow}
        {endsEarlier && <p className="note">More recent messages</p>}
      </Fragment>
    );
  }
  const rows = (earlier ? [earlier, ...messages] : messages).filter((m) => !inTurns.has(m.id)).map((m, i, all) => row(m, all[i - 1]));
  const unsent = pending.map((p) => (
    <OwnerMessage key={p.clientId} text={p.text} attachments={p.attachments} skills={skills} mentions={p.mentions} joining={!heldBefore.has(p.clientId)} unsent={p} offline={link === "offline"} onResend={props.onResend} onDiscard={props.onDiscard} />
  ));
  if (writing && writing.turn.team !== "waiting") {
    const { turn, steps, draft } = writing;
    const progress = progressOf(bot, writing, props.running, !!draft, { offline: link === "offline", lost });
    rows.push(
      <BotTurn
        key={drawn.has(turn.id) ? `live:${turn.id}` : `turn:${turn.id}`}
        joining={!heldBefore.has(turn.id)}
        turn={turn.id}
        mentions={mentionsByTurn.get(turn.id)}
        bot={bot.name}
        process={steps.length ? { steps, omitted: 0 } : null}
        reply=""
        draft={draft}
        progress={progress}
        startedAt={turn.startedAt}
        message={within}
        unsent={unsent}
        onRetry={!offline && progress.halted === "alone" ? () => props.onRetry() : !offline && !turn.stopping && !bot.online && (progress.halted === "unreachable" || progress.halted === "reconnecting") ? () => props.onRetry(turn.id) : undefined}
        onBilling={progress.halted === "paused" ? props.onBilling : undefined}
      />,
    );
  } else rows.push(...unsent);

  return (
    <BotFiles value={bot.id}>
      <div
        hidden={terminal}
        ref={scroller}
        data-new-content={newContent || undefined}
        className="conversation-scroll relative min-h-0 flex-1 overflow-y-auto overscroll-contain"
        onTouchStart={(e) => {
          const { clientY } = e.touches[0]!;
          finger.current = { from: clientY, at: clientY };
        }}
        onTouchMove={(e) => {
          const { clientY } = e.touches[0]!;
          const { from, at } = finger.current ?? { from: clientY, at: clientY };
          finger.current = { from, at: clientY };
          if (clientY > at) scroll.current.pulledBack();
          if (clientY - from > PUT_AWAY_PX) (document.activeElement as HTMLElement | null)?.blur();
        }}
        onTouchEnd={(e) => { if (!e.touches.length) finger.current = null; }}
        onTouchCancel={() => { finger.current = null; }}
        onWheel={(e) => { if (e.deltaY < 0) scroll.current.pulledBack(); }}
        onClickCapture={(e) => {
          const target = e.target as Element;
          reading.current = target.closest(".earlier-messages")?.parentElement ?? null;
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          const following = scroll.current.following;
          scroll.current.scrolled(el);
          if (!following && scroll.current.following) jumpToLatest();
          else if (scroll.current.following && !atBottom(el)) follow(el);
          if (!scroll.current.following) place.current.scrolled(el);
          updateScrollFade(el);
        }}
      >
        <div className={cx("thread mx-auto flex flex-col gap-(--aside) overflow-y-clip px-5 pt-2 pb-4 max-md:px-1 max-md:pt-0", (empty || unloaded) && "h-full")}>
          <div ref={top} data-fleeting className={cx("shrink-0 text-center text-13 leading-5 text-ink-3", messages.length > 0 ? "-mb-2 h-5" : "h-px")}>
            {messages.length > 0 && older === "loading" && "Loading…"}
            {messages.length > 0 && older === "failed" && !offline && <span role="alert">Couldn’t load earlier messages. {loadAgain}</span>}
          </div>
          {empty && <Empty bot={bot} main={tab.main} onBilling={props.onBilling} />}
          {unloaded && (offline ? <p className="note">This session loads once you’re back online.</p>
            : older === "failed" ? <p className="note" role="alert">Couldn’t load this session. {loadAgain}</p>
            : <div role="status" aria-label="Loading session" className="grid flex-1 place-items-center"><Spinner size={20} /></div>)}
          {earlier === null && <p className="note" role="alert">Couldn’t load the selected message. <a href={location.href}>Try again</a></p>}
          {!empty && rows}
        </div>
      </div>
      <div hidden={terminal} className="relative z-10 h-0 shrink-0" aria-live="polite">
        {newContent && (
          <button
            type="button"
            onClick={jumpToLatest}
            className="absolute bottom-3 left-1/2 inline-flex h-8.5 -translate-x-1/2 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-white pr-3.5 pl-2.5 font-sans text-13 font-medium whitespace-nowrap text-ink shadow-card outline-none pointer-coarse:h-10 hover:bg-canvas focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink/40 motion-safe:transition-[translate,opacity] motion-safe:starting:translate-y-1 motion-safe:starting:opacity-0"
          >
            <Icon icon={ArrowDown02Icon} size={16} />
            New content
          </button>
        )}
      </div>
      {bot.state === "failed" && (
        <Banner tone="bad" action={<Button size="sm" onClick={() => props.onRetry()}>Try again</Button>}>
          Its computer could not be set up.
        </Banner>
      )}
      {terminal && (
        <Suspense fallback={<div className="terminal-view" />}>
          <TerminalView ticket={tab.ticket!} harness={tab.harness} standalone={tab.standalone === true} onBack={() => props.onView("chat")} />
        </Suspense>
      )}
      {tab.view === "returning" && <Banner>{tab.standalone ? "Closing the native terminal…" : "Bringing what was said in the terminal into the chat…"}</Banner>}
      {props.notice && (
        <Banner action={<Button size="sm" variant="ghost" onClick={props.onNotice}>OK</Button>}>
          {props.notice}
        </Banner>
      )}
      {!terminal && asked !== undefined && <NotifyOffer key={live!.turn.id} device={props.notifications} asked={asked} />}
      {!terminal && <WaitLine key={tab.id} bot={bot.id} waits={tab.waits ?? []} offline={offline} />}
      {!terminal && worktree && <WorktreeLine worktree={worktree} />}
      {!terminal && (
        <Composer
          bot={bot.id}
          teammates={teammates}
          draft={tab.id}
          commands={commands}
          skills={skills}
          actions={actions}
          onCommand={command}
          onCompose={composing}
          offline={offline}
          placeholder={making ? (isHeld(bot) ? `${bot.name} has not started yet` : `${bot.name} is setting up…`) : link === "offline" ? "Offline. Reconnecting…" : teammates.length ? "Ask anything, @ for bots, / for commands" : "Ask anything, / for commands"}
          locked={making || bot.state === "deleting"}
          busy={busy}
          sending={pending.some((p) => !p.failed)}
          model={
            <ModelPicker
              open={picking}
              onOpenChange={setPicking}
              disabled={offline}
              catalogs={props.catalogs}
              tab={tab}
              harnesses={bot.harnesses ?? ["claude"]}
              efforts={bot.efforts}
              onPick={props.onModel}
            />
          }
          onSend={send}
          onStop={props.onStop}
          stopping={live?.turn.stopping === true}
          onSendNow={props.unread.size > 0 ? props.onSendNow : undefined}
        />
      )}
      {automation && (
        <Suspense>
          <ChatAutomation bot={bot.id} chat={tab.id} seq={props.infoSeq} opened={automation} offline={offline} onOpenTab={props.onOpenTab} />
        </Suspense>
      )}
    </BotFiles>
  );
}

function OwnerBubble({ text, skills, mentions, className }: { text: string; mentions?: BotMention[]; skills: ReadonlySet<string>; className?: string }) {
  const start = useMemo(() => preview(text), [text]);
  const [whole, setWhole] = useState(false);
  return (
    <div className={cx("bubble own", className)}>
      <OwnerText text={whole ? text : start ?? text} skills={skills} mentions={mentions} />
      {start !== null && (
        <button
          type="button"
          aria-expanded={whole}
          onClick={() => setWhole(!whole)}
          className="m-0 mt-1 block cursor-pointer border-0 bg-transparent p-0 font-sans text-13 font-medium text-white/70 outline-none hover:text-white focus-visible:underline max-md:min-h-9"
        >
          {whole ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

/** What an empty tab shows: the computer being set up or what that waits for, a new bot ready for its first message, or
 * a new line of work. */
function Empty({ bot, main, onBilling }: { bot: BotView; main: boolean; onBilling: () => void }) {
  const making = bot.state === "making";
  const waits = making ? firstStart(bot) : null;
  const [title, body] =
    waits ??
    (making
      ? ["Setting up its computer", `This takes about half a minute. You can leave this page; ${bot.name} keeps going.`]
      : main
        ? [`${bot.name} is ready`, "Tell it what to do. It works on its own computer and reports back here."]
        : ["A new line of work", `${bot.name} starts fresh here, beside its other sessions.`]);
  return (
    <div className="grid flex-1 place-items-center p-6">
      <div className="flex max-w-95 flex-col items-center text-center">
        <BotFace seed={seedOf(bot)} image={bot.avatar} variant="illustration" life={stoneLife(bot)} lively />
        <h3 key={title} className="m-0 mt-4 animate-fade-in text-18 font-semibold tracking-[-0.01em]">{title}</h3>
        <p key={body} className="m-0 mt-1.5 animate-fade-in text-balance text-14 text-ink-2">{body}</p>
        <Fold open={making && waits === null}>
          {() => (
            <div role="progressbar" aria-label="Setting up" className="mt-5 h-1 w-55 overflow-hidden rounded-full bg-subtle">
              <i className="block h-full w-[42%] animate-[setup_1.6s_ease-in-out_infinite] rounded-full bg-hat motion-reduce:animate-none" />
            </div>
          )}
        </Fold>
        {making && bot.paused && <Button size="sm" className="mt-4" onClick={onBilling}>Go to Billing</Button>}
      </div>
    </div>
  );
}

/** What a new bot's first start waits for, or null. */
function firstStart(bot: BotView): [title: string, body: string] | null {
  if (bot.paused) return ["Out of compute hours", `${bot.name} starts by itself as soon as your account has hours again.`];
  if (bot.waiting !== undefined) {
    const rule = bot.waiting === 1 ? "One of your bots runs at a time." : `Up to ${bot.waiting} of your bots run at once.`;
    return ["Waiting its turn", `${rule} ${bot.name} starts as soon as another one is done. Waiting uses no compute hours.`];
  }
  return bot.queued ? ["Waiting for a free computer", `${bot.name} starts as soon as there is one. Waiting uses no compute hours.`] : null;
}

/** A note's text with its https links made links, such as where the owner decides an approval. */
function linked(text: string) {
  return text.split(/(https:\/\/[^\s]+)/).map((part, i) =>
    i % 2 ? (
      <a key={i} href={part} target="_blank" rel="noreferrer">
        {part}
      </a>
    ) : (
      part
    ),
  );
}

/** A card's button puts text in the composer of the chat on screen for the owner to finish. */
const COMPOSE = "bucky:compose";
const TerminalView = lazy(() => import("./Terminal").then((m) => ({ default: m.TerminalView })));
const AbilityCard = part<CardProps>(() => import("./Cards").then((m) => m.AbilityCard, () => ({ card }) => <p className="note">{cardLine(card)} · Reload to view card</p>));
void AbilityCard.ahead();

const ChatAutomation = part(() => import("./ChatAutomation").then((m) => m.ChatAutomation));

const Message = memo(function Message({ message, anchor, joining, inTurn, said, onAnswer, onScreen, onChrome, onAutomation, offline, active }: { active: boolean; message: MessageView; anchor: Ref<HTMLElement> | undefined; joining: boolean; inTurn: boolean; said: string | null; onAnswer: (text: string) => void; onScreen: (() => void) | null; onChrome: CardHost["openChrome"]; onAutomation: CardHost["openAutomation"]; offline: boolean }) {
  const row = useJoining<HTMLDivElement>(joining, undefined, anchor);
  if (!message.card && !message.spoken) return <div ref={row} className="note">{linked(message.text)}</div>;
  const content = message.card ? (
    <Suspense fallback={<p className="note">{cardLine(message.card)}</p>}>
      <AbilityCard card={message.card} said={said} host={{ active, send: onAnswer, openScreen: onScreen, openChrome: onChrome, openAutomation: onAutomation, compose: (text) => window.dispatchEvent(new CustomEvent(COMPOSE, { detail: text })), offline }} />
    </Suspense>
  ) : (
    <Bubble>{message.text}</Bubble>
  );
  if (inTurn) return <div ref={row} className="said w-full">{content}</div>;
  return (
    <div ref={row} className="turn">
      {message.card ? <div className="said w-full">{content}</div> : content}
    </div>
  );
});

/** What the owner said first after a card, sent or on its way: a message answers every question open in its session. */
function saidAfter(card: MessageView, messages: MessageView[], pending: Pending[]): string | null {
  return messages.find((m) => m.role === "owner" && m.id > card.id)?.text ?? pending.find((p) => !p.failed)?.text ?? null;
}

function RunLink({ run, onOpen }: { run: MessageRun; onOpen: () => void }) {
  return (
    <button
      type="button"
      title="Open this run"
      onClick={onOpen}
      className="run-link m-0 -ml-1 flex min-h-6.5 max-w-full cursor-pointer items-center gap-1.75 self-start rounded-sm border-0 bg-transparent px-1 py-0 font-sans text-14 leading-normal text-ink-3 outline-none hover:text-ink-2 focus-visible:shadow-focus pointer-coarse:min-h-9"
    >
      <Icon icon={run.kind === "repair" ? GitPullRequestIcon : Clock01Icon} size={15} className="shrink-0" />
      <span className="truncate">{run.title}</span>
      <Icon icon={ArrowRight01Icon} size={14} className="shrink-0" />
    </button>
  );
}

const SENDING_SHOWN_MS = 400;
/** A bot between two steps reads a message at once. */
const UNREAD_SHOWN_MS = 2_000;

const OwnerMessage = memo(function OwnerMessage({ text, attachments, skills, mentions, unsent, unread, offline = false, joining = false, anchor, onResend, onDiscard, onSendNow }: {
  text: string;
  attachments: AttachmentRef[];
  skills: ReadonlySet<string>;
  mentions?: BotMention[];
  /** Set until the server has the message. */
  unsent?: Pending;
  /** Set while the running turn has not read it. */
  unread?: { by: string; sendNow?: true; later?: true };
  offline?: boolean;
  joining?: boolean;
  anchor?: Ref<HTMLElement> | undefined;
  onResend?: (pending: Pending) => void;
  onDiscard?: (pending: Pending) => void;
  onSendNow?: () => void;
}) {
  const row = useJoining<HTMLDivElement>(joining, "100% 100%", anchor);
  const waited = useLinger(unread !== undefined, CLOSE_MS);
  return (
    <div ref={row} className="owner flex max-w-[min(82%,560px)] flex-col items-end gap-(--between) self-end">
      <Attachments items={attachments} />
      {text && <OwnerBubble text={unsent?.position ? unsent.failed ? "Location not sent" : "Sharing location…" : text} skills={skills} mentions={mentions} className={unsent?.failed ? "shadow-[inset_0_0_0_1px_var(--color-bad)]" : undefined} />}
      {unsent?.failed ? (
        <p className="m-0 px-4 text-right text-12 text-ink-3">
          <span className="text-bad">{unsent.failed}</span>{" "}
          <span className="inline-flex gap-2.5">
            {!unsent.position && <TextAction label="Retry" onClick={() => onResend?.(unsent)} />}
            <TextAction label="Delete" onClick={() => onDiscard?.(unsent)} />
          </span>
        </p>
      ) : unsent ? (
        <Waits key={unsent.at} after={SENDING_SHOWN_MS}>{offline ? "Sends when you’re back online" : "Sending…"}</Waits>
      ) : waited && (
        <Waits after={UNREAD_SHOWN_MS}>
          {unread && (unread.sendNow ? "Sending now…" : <>{unread.by} {unread.later ? "will read this when it’s done" : "hasn’t read this yet"} <TextAction label="Send now" title="Send now (Esc)" disabled={offline} onClick={() => onSendNow?.()} /></>)}
        </Waits>
      )}
    </div>
  );
});

/** What a message waits for, or nothing once it no longer does. Most wait for less than anyone notices, so only a slow one says it. */
function Waits({ after, children }: { after: number; children: React.ReactNode }) {
  const waiting = children !== undefined;
  const words = useRef(children);
  useLayoutEffect(() => {
    if (waiting) words.current = children;
  });
  return (
    <div className="-mt-1.5">
      <Fold open={useLasting(waiting, after)}>{() => <p className="m-0 animate-fade-in px-4 pt-1.5 text-right text-12 text-ink-3">{waiting ? children : words.current}</p>}</Fold>
    </div>
  );
}

function FileIcon() {
  return (
    <svg className="file-icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z M14 3v5h5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  );
}

const noOffers: ComposerOffers = { active: [], actions: [], skills: [] };

function useComposerOffers(bot: string, seq: number | undefined): ComposerOffers {
  const [cached, setCached] = useState<{ bot: string; seq: number | undefined; offers: ComposerOffers } | null>(null);
  useEffect(() => {
    let live = true;
    composerOffers(bot).then(
      (offers) => { if (live) setCached({ bot, seq, offers: { ...offers, active: offers.active ?? [] } }); },
      () => { if (live) setCached(null); },
    );
    return () => { live = false; };
  }, [bot, seq]);
  return cached?.bot === bot && cached.seq === seq ? cached.offers : noOffers;
}

/** What came of a message the chat takes for itself; with a problem, it stays in the box. */
interface Handled {
  problem: string | null;
}

function Composer(props: {
  bot: string;
  teammates: BotView[];
  /** The tab whose draft this is. */
  draft: string;
  commands: ComposerCommand[];
  skills: ReadonlySet<string>;
  /** The installed abilities' actions, each offered while the composer is empty, and their manual skills. */
  actions: ComposerOffers;
  /** Acts on a message the chat handles itself; null for any other. */
  onCommand: (text: string) => Handled | null;
  onCompose: () => void;
  /** What is sent waits on this device until it is back online. */
  offline: boolean;
  /** Shown in the empty box. */
  placeholder: string;
  /** The bot cannot take a message, such as while its computer is set up. */
  locked: boolean;
  busy: boolean;
  /** A message is on its way, so a turn is about to run. */
  sending: boolean;
  /** The model picker, in the box's bottom bar. */
  model: React.ReactNode;
  onSend: (text: string, attachments: AttachmentRef[], mentions?: BotMention[]) => void;
  onStop: () => void;
  /** The running turn ends by the owner's Stop. */
  stopping: boolean;
  /** Set while the running turn has not read something. */
  onSendNow?: () => void;
}) {
  const { busy } = props;
  const offline = props.offline || props.locked;
  const draft = useDraft(props.draft);
  const { text, uploads, placed, mentions } = draft;
  const setText = (text: string) => editDraft(props.draft, { text });
  const [question, setQuestion] = useState<string | null>(null);
  const [active, setActive] = useState<number | null>(null);
  const listId = useId();
  const [dismissed, setDismissed] = useState(true);
  const [caret, setCaret] = useState(text.length);
  const suggestions = useMemo(
    () => dismissed ? null : botSuggestions(props.teammates, text, caret, mentions) ?? groupedSuggestions(props.commands, text, props.actions.globalSkills, caret, props.skills),
    [dismissed, props.teammates, mentions, props.commands, props.actions.globalSkills, text, caret, props.skills],
  );
  const offering = suggestions !== null;
  const tagging = offering && "bot" in suggestions.options[0]!;
  const selected = offering ? Math.min(active ?? suggestions.preferred, suggestions.options.length - 1) : 0;
  const selectedOption = useRef<HTMLButtonElement>(null);
  const [refused, setProblem] = useState<string | null>(null);
  const tooMuch = attachmentProblem(uploads);
  const problem = refused ?? tooMuch;
  const area = useRef<HTMLTextAreaElement>(null);
  const { picker } = useContext(Sharing)!;
  const touch = isTouch();
  const uploading = uploads.some((u) => u.ref === null && u.error === null);
  const large = uploads.some((u) => u.size > SMALL_FILE_MAX_BYTES && !u.error);
  const written = isWritten(draft);
  // The message is saved a moment before its turn is announced.
  const working = useLinger(busy || props.sending, 150);
  const stops = working && !written;
  const ready = !props.locked && !uploading && uploads.every((u) => u.ref) && !tooMuch && written;

  useLayoutEffect(() => {
    selectedOption.current?.scrollIntoView({ block: "nearest" });
  }, [offering, selected, text]);

  useEffect(() => {
    const onCompose = (event: Event) => {
      setText(String((event as CustomEvent<string>).detail));
      area.current?.focus({ preventScroll: true });
    };
    window.addEventListener(COMPOSE, onCompose);
    return () => window.removeEventListener(COMPOSE, onCompose);
  }, []);

  const before = useRef(placed);
  useEffect(() => {
    if (placed > before.current && !touch) area.current?.focus();
    before.current = placed;
  }, [placed, touch]);

  function patch(id: string, change: Partial<Upload>) {
    editDraft(props.draft, ({ uploads }) => ({ uploads: uploads.map((u) => (u.id === id ? { ...u, ...change } : u)) }));
  }

  function add(files: File[]) {
    if (files.length === 0) return;
    const why = props.offline ? "You’re offline. Attach files once you’re back." : attachmentProblem([...uploads, ...files]);
    setProblem(why);
    if (why) return;
    if (!large && files.every(file => file.size <= SMALL_FILE_MAX_BYTES)) props.onCompose();
    for (const file of files) {
      const added = newUpload(file);
      editDraft(props.draft, ({ uploads }) => ({ uploads: [...uploads, added] }));
      uploadFile(props.bot, file, added, (progress) => patch(added.id, { progress }))
        .then((ref) => patch(added.id, { ref, progress: 1 }))
        .catch((error: Error) => patch(added.id, { error: error.message }));
    }
  }

  function remove(u: Upload) {
    u.controller?.abort();
    if (u.preview) URL.revokeObjectURL(u.preview);
    editDraft(props.draft, ({ uploads }) => ({ uploads: uploads.filter((x) => x.id !== u.id) }));
    setProblem(null);
  }

  function pick(command: Command & { bot?: BotView }) {
    const el = area.current;
    if (!el || !suggestions) return;
    const { start, end } = suggestions.token;
    const bot = command.bot;
    const space = end === text.length || text[end] === " " || (bot && /[\p{L}\p{N}_+-]/u.test(text[end]!)) ? " " : "";
    el.setRangeText((bot ? "@" : "/") + command.name + space, start, text[end] === " " ? end + 1 : end, "end");
    if (bot) {
      const tag = { bot: bot.id, seed: bot.avatarSeed, name: bot.name, start };
      const tags = [...moveMentions(text, el.value, mentions), tag].sort((a, b) => a.start - b.start);
      editDraft(props.draft, { text: el.value, mentions: tags });
    } else setText(el.value);
    setCaret(el.selectionEnd);
    setActive(null);
    el.focus({ preventScroll: true });
    setDismissed(true);
  }

  function submit() {
    if (!ready) return;
    const handled = !mentions.length && uploads.length === 0 ? props.onCommand(text.trim()) : null;
    if (handled) {
      setProblem(handled.problem);
      if (handled.problem) return;
      clearDraft(props.draft);
      setQuestion(null);
      return;
    }
    const offset = text.length - text.trimStart().length;
    const tags = mentions.map(m => ({ ...m, start: m.start - offset }));
    props.onSend(text.trim(), uploads.map((u) => u.ref!), tags.length ? tags : undefined);
    for (const { preview } of uploads) if (preview) URL.revokeObjectURL(preview);
    clearDraft(props.draft);
    setQuestion(null);
    setProblem(null);
  }

  return (
    <form
      className={cx(
        "thread composer relative mx-auto mt-2 flex flex-col bg-white pt-3.5 shadow-composer transition-[box-shadow,opacity] duration-200 focus-within:shadow-composer-focus",
        "max-md:mb-(--foot) max-md:gap-1 max-md:rounded-[28px] max-md:px-3 max-md:pt-3 max-md:pb-2",
        "md:mb-[calc(--spacing(5)+env(safe-area-inset-bottom))] md:gap-3 md:rounded-[22px] md:px-3.5 md:pb-2.5",
        props.locked && "opacity-55",
      )}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {(uploads.length > 0 || problem) && (
        <div className="tray">
          {problem && <p role="alert" className="tray-problem">{problem}</p>}
          {[...new Set(uploads.map(u => u.error))].map(error => error && <p key={error} role="alert" className="tray-problem">{error}</p>)}
          {uploads.map((u) => (
            <div key={u.id} className={`chip${u.error ? " failed" : ""}`} title={u.error ?? u.name}>
              {u.preview ? <img src={u.preview} alt="" /> : <FileIcon />}
              <span className="chip-text">
                <span className="file-name">{u.name}</span>
                <span className="file-size">{u.error ? "Not uploaded" : u.ref ? fileSize(u.size) : `${Math.round(u.progress * 100)}%`}</span>
              </span>
              {!u.ref && !u.error && <span className="chip-progress" style={{ width: `${u.progress * 100}%` }} />}
              <button type="button" className="chip-remove" aria-label={`Remove ${u.name}`} onClick={() => remove(u)}>
                ×
              </button>
            </div>
          ))}
          {large && (
            <p className="m-0 basis-full text-12 text-balance text-ink-3">
              Files over 25&nbsp;MB share {LARGE_UPLOADS.allowanceGB}&nbsp;GB every {LARGE_UPLOADS.days}&nbsp;days.
              We keep the newest {LARGE_UPLOADS.retainedGB}&nbsp;GB for up to {LARGE_UPLOADS.days}&nbsp;days and delete older files.
              Drafts expire in {LARGE_UPLOADS.draftHours}&nbsp;hours.
            </p>
          )}
        </div>
      )}
      {question !== null && text.startsWith("/") && <p className="composer-question">{question}</p>}
      {!offering && text === "" && uploads.length === 0 && props.actions.actions.length > 0 && (
        <div className="composer-actions" role="group" aria-label="Actions">
          {props.actions.actions.map((a) => (
            <button
              key={a.id}
              type="button"
              className="action-chip"
              disabled={props.locked}
              onClick={() => {
                const effect = a.do;
                if ("send" in effect) return props.onSend(effect.send, []);
                if ("open" in effect) return void window.open(effect.open, "_blank", "noopener");
                if ("skill" in effect) {
                  if (effect.input) return props.onSend(`/${effect.skill} ${effect.input}`, []);
                  setText(`/${effect.skill} `);
                  setQuestion(props.actions.skills.find((s) => s.name === effect.skill)?.ask ?? null);
                } else setText(effect.compose);
                area.current?.focus({ preventScroll: true });
              }}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}
      {offering && (
        <div id={listId} className="commands absolute inset-x-0 bottom-full z-10 mb-2 overscroll-contain pointer-coarse:glass pointer-coarse:border-0" role="listbox" aria-label={tagging ? "Delegate to a bot" : "Commands"}>
          {suggestions.options.map((command, i) => (
            <button
              key={"bot" in command ? command.bot.id : command.name}
              id={`${listId}-${i}`}
              type="button"
              role="option"
              ref={i === selected ? selectedOption : null}
              aria-selected={!touch && i === selected}
              tabIndex={-1}
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => setActive(i)}
              onClick={() => pick(command)}
            >
              {"bot" in command ? (
                <span className="flex w-full min-w-0 items-center gap-2.5" title={command.description || undefined}>
                  <span className="size-6 shrink-0 rounded-md"><BotFace seed={seedOf(command.bot)} image={command.bot.avatar} /></span>
                  <span className="truncate text-14 font-medium text-ink">{command.name}</span>
                  {props.teammates.some(b => b.name === command.name && b.id !== command.bot.id) && <span className="truncate text-13 text-ink-3">{command.bot.id}</span>}
                </span>
              ) : (
                <>
                  <span className="command-name shrink-0 text-13 leading-4.5 font-semibold">/{command.name}</span>
                  {command.description && (
                    <span className="command-description max-w-full truncate text-13 leading-4.5 text-ink-3" title={command.description}>{commandSummary(command.description)}</span>
                  )}
                </>
              )}
            </button>
          ))}
        </div>
      )}
      {mentions.length > 0 && uploads.length > 0 && (
        <p className="mx-1 my-0 text-12 leading-4 text-ink-3" role="status">Attached files go to all mentioned bots.</p>
      )}
      <MessageInput
        area={area}
        available={props.commands}
        mentions={mentions}
        skills={props.skills}
        rows={1}
        value={text}
        disabled={props.locked}
        placeholder={props.placeholder}
        name="message"
        aria-label="Message"
        aria-autocomplete="list"
        aria-controls={offering ? listId : undefined}
        aria-activedescendant={offering && !touch ? `${listId}-${selected}` : undefined}
        onFocus={(e) => {
          setCaret(e.currentTarget.selectionStart);
          setDismissed(false);
        }}
        onBlur={() => setDismissed(true)}
        onSelect={(e) => {
          const { selectionStart, selectionEnd } = e.currentTarget;
          const next = selectionStart === selectionEnd ? selectionStart : -1;
          if (next !== caret) setActive(null);
          setCaret(next);
        }}
        onChange={(e) => {
          if (e.target.value && !large) props.onCompose();
          setText(e.target.value);
          setCaret(e.target.selectionStart);
          setDismissed(false);
          setActive(null);
        }}
        onPaste={(e) => {
          const files = [...e.clipboardData.files];
          const long = files.length ? null : pastedFile(text, e.clipboardData.getData("text/plain"));
          if (files.length || long) {
            e.preventDefault();
            add(long ? [long] : files);
          }
        }}
        onKeyDown={(e) => {
          if (offering && !e.nativeEvent.isComposing) {
            const offered = suggestions.options;
            const move = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
            if (move) {
              e.preventDefault();
              setActive((selected + move + offered.length) % offered.length);
              return;
            }
            const chosen = offered[selected]!;
            const complete = !tagging && suggestions.token.name === chosen.name && caret === text.length;
            if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !complete)) {
              e.preventDefault();
              pick(chosen);
              return;
            }
            if (e.key === "Escape") {
              e.preventDefault();
              setDismissed(true);
              return;
            }
          }
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter" && !e.shiftKey && !touch) {
            e.preventDefault();
            submit();
          }
          if (e.key === "Escape" && props.onSendNow && !offline) {
            e.preventDefault();
            props.onSendNow();
          }
        }}
      />
      <div className="mt-3 flex items-center gap-1.5 text-ink-2 max-md:mt-1">
        <input
          ref={picker}
          type="file"
          name="attachments"
          multiple
          hidden
          onChange={(e) => {
            add([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
        <IconButton
          icon={PlusIcon}
          iconSize={17}
          strokeWidth={2.25}
          label="Attach files"
          disabled={offline}
          onClick={() => chooseAttachment(picker.current)}
          className="-ml-px not-hover:text-ink-3/80"
        />
        <span className="flex-1" />
        {props.model}
        {busy && written && !props.stopping && <StopButton onStop={props.onStop} disabled={offline} />}
        <SendButton
          stops={stops}
          onStop={props.onStop}
          disabled={stops ? !busy || offline || props.stopping : !ready}
          dimmed={!stops || offline || props.stopping}
        />
      </div>
    </form>
  );
}
