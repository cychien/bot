import { Tabs } from "@base-ui/react/tabs";
import {
  ArrowDown01Icon,
  ArrowDown02Icon,
  ArrowLeft01Icon,
  ArrowUp02Icon,
  Cancel01Icon,
  ComputerTerminal01Icon,
  InformationCircleIcon,
  MessageAdd01Icon,
  MessageMultiple01Icon,
  MoreHorizontalIcon,
  PencilEdit02Icon,
  PlusIcon,
} from "@hugeicons/core-free-icons";
import { Suspense, lazy, memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type AttachmentRef, type BotView, type Catalogs, type Command, type MessageView, type Outcome, type Process as ProcessView, type TabView, TAB_TITLE_LIMIT, attachmentProblem } from "../../src/clientwire";
import { leadingCommand, suggest } from "./commands";
import { ConversationScroll, atBottom } from "./conversationScroll";
import { RING_AGAIN_MS, RUNNING_TABS } from "../../src/model";
import { CODEX_SIGN_IN, type HarnessId, workspaceUnauthorized } from "../../src/wire";
import { type ReplyMotion, ReplyText, useReplyTransition } from "./MessageText";
import { ModelPicker } from "./ModelPicker";
import { effortLabel, modelCommand, modelName } from "./models";
import { composerOffers } from "./api";
import { cardLine } from "../../src/catalog";
import { BUILT_IN } from "../../src/abilityFormat";
import type { ComposerOffers } from "../../src/abilities";
import type { LinkState } from "./socket";
import { Process } from "./Process";
import { type Session, SessionIcon, tabName } from "./SessionMark";
import { SessionMenu } from "./SessionMenu";
import { BotFace } from "./ui/avatar";
import { AddButton, Button, IconButton } from "./ui/button";
import { cx } from "./ui/cx";
import { Dialog } from "./ui/dialog";
import { Input } from "./ui/field";
import { Icon } from "./ui/icon";
import { HarnessLogo } from "./ui/logos";
import { MenuItem, Submenu } from "./ui/menu";
import { List, Row } from "./ui/panel";
import { type Live, type Pending, conversationStarted, liveReply } from "./store";
import { type Upload, attachmentUrl, fileSize, newUpload, uploadFile } from "./uploads";

interface SessionProps {
  bot: BotView;
  sessions: Session[];
  onOpenTab: (id: string) => void;
  onNewTab: () => void;
  link: LinkState;
  onBack: () => void;
  info: boolean;
  onInfo: () => void;
}

interface Props extends SessionProps {
  tab: TabView;
  onDeleteTab: (tab: TabView) => void;
  /** How many of the bot's tabs run now. */
  running: number;
  commands: Command[];
  /** Moves whenever the bot's settings change, so its abilities' actions are read again. */
  infoSeq: number | undefined;
  /** The models each agent on the bot's machine offers; an agent's are missing until it said. */
  catalogs: Catalogs;
  messages: MessageView[];
  pending: Pending[];
  live: Live | null;
  complete: boolean;
  onRename: (title: string) => void;
  onCloseTab: (tab: TabView) => void;
  onModel: (model: string, effort: string | null, harness: HarnessId) => void;
  /** Open the tab's conversation in a terminal, or bring it back to the chat. */
  onView: (view: "chat" | "terminal") => void;
  /** Why the terminal did not open, until dismissed. */
  notice: string | null;
  onNotice: () => void;
  onWake: () => void;
  onSend: (text: string, attachments: AttachmentRef[]) => void;
  onResend: (pending: Pending) => void;
  onStop: () => void;
  onFresh: () => void;
  onRetry: () => void;
  onOlder: () => Promise<void>;
}

const CHAT = "chat @container/chat flex h-full min-h-0 flex-col bg-white font-sans text-15 text-ink antialiased";

export function Chat(props: Props | (SessionProps & { tab: null })) {
  if (!props.tab) return <SessionPicker {...props} />;
  const { bot, tab, onOpenTab } = props;
  return (
    <Tabs.Root render={<section />} className={CHAT} aria-label={`Chat with ${bot.name}`} value={tab.id} onValueChange={onOpenTab}>
      <ChatHeader {...props}>
        <SessionTabs {...props} />
        <SessionActions key={tab.id} {...props} />
      </ChatHeader>
      <Tabs.Panel key={tab.id} value={tab.id} className="flex min-h-0 flex-1 flex-col">
        <Conversation {...props} />
      </Tabs.Panel>
    </Tabs.Root>
  );
}

function ChatHeader({ bot, onBack, onInfo, children }: Pick<SessionProps, "bot" | "onBack" | "onInfo"> & { children: React.ReactNode }) {
  return (
    <header className="flex shrink-0 items-center gap-x-1 pt-[env(safe-area-inset-top)] pr-2.5 pl-[var(--chat-inset,10px)] shadow-[inset_0_-1px_var(--color-line)] max-md:gap-x-0.5 max-md:px-1 max-[540px]:flex-wrap">
      <IconButton icon={ArrowLeft01Icon} label="All bots" onClick={onBack} className="md:hidden" />
      <div className="mr-1.5 flex h-10 min-w-0 max-w-[min(32%,200px)] shrink-0 items-center max-[540px]:max-w-[42%]">
        <button
          type="button"
          title="Bot info"
          onClick={onInfo}
          className="flex h-7 min-w-0 items-center gap-1.5 rounded-md border-0 bg-transparent px-2.5 py-0 text-left text-14 outline-none hover:bg-subtle focus-visible:shadow-focus"
        >
          <span className="grid size-5 shrink-0 rounded-sm"><BotFace seed={bot.avatarSeed} image={bot.avatar} variant="icon" /></span>
          <span className="truncate font-medium">{bot.name}</span>
        </button>
      </div>
      {children}
    </header>
  );
}

function SessionPicker(props: SessionProps) {
  const { bot, sessions, onOpenTab, onNewTab, link } = props;
  const empty = sessions.length === 0;
  return (
    <section className={CHAT} aria-label={`Chat with ${bot.name}`}>
      <ChatHeader {...props}>
        <IconButton icon={InformationCircleIcon} label="Bot info" aria-pressed={props.info} onClick={props.onInfo} className="ml-auto" />
      </ChatHeader>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-10">
        <div className="m-auto flex w-full max-w-95 flex-col items-center gap-4">
          <div className="flex flex-col items-center gap-4.5">
            <BotFace seed={bot.avatarSeed} image={bot.avatar} variant="illustration" />
            <h2 className="m-0 text-18 font-semibold tracking-[-0.01em]">{empty ? "No sessions yet" : "Open a session"}</h2>
          </div>
          {!empty && (
            <div className="w-full">
              <List>
                {sessions.map(({ tab, mark }) => (
                  <Row
                    key={tab.id}
                    lead={<SessionIcon tab={tab} mark={mark} />}
                    title={tabName(tab)}
                    onClick={() => onOpenTab(tab.id)}
                    disabled={tab.closedAt !== null && link !== "open"}
                  />
                ))}
              </List>
            </div>
          )}
          <Button icon={PlusIcon} variant={empty ? "primary" : "secondary"} onClick={onNewTab} disabled={link !== "open" || bot.state === "deleting"}>
            New session
          </Button>
        </div>
      </div>
    </section>
  );
}

function SessionTabs({ bot, tab: current, sessions, onNewTab, onCloseTab, link }: Props) {
  const visible = sessions.filter((session) => session.open);
  const multiple = visible.length > 1;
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
    <div className={cx("flex h-10 min-w-0 items-center gap-1", multiple ? "max-[540px]:order-last max-[540px]:h-9 max-[540px]:w-full" : "max-[540px]:flex-1")}>
      <div ref={rail} className={cx("h-full min-w-0 scroll-px-6 overflow-x-auto overscroll-x-contain [scrollbar-width:none]", multiple && "session-tabs")}>
        <Tabs.List ref={list} aria-label="Sessions" className={cx("flex h-full w-max border-0 border-l border-solid border-line", !multiple && "max-[540px]:max-w-full")}>
          {visible.map(({ tab, mark }) => (
            <div key={tab.id} role="presentation" className="group/tab relative flex min-w-36 max-w-56 shrink-0 border-0 border-r border-solid border-line @max-[640px]/chat:min-w-24 @max-[640px]/chat:max-w-36 max-[540px]:only:min-w-0 max-[540px]:only:shrink">
              <Tabs.Tab
                value={tab.id}
                title={tabName(tab)}
                className="flex min-w-0 flex-1 items-center gap-1.5 border-0 bg-transparent py-0 pr-8 pl-3 text-13 text-ink-2 outline-none hover:bg-black/[0.025] focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-ink/40 aria-selected:bg-black/5 aria-selected:font-medium aria-selected:text-ink aria-selected:shadow-[inset_0_-2px_var(--color-ink)]"
              >
                {(tab.automation || mark) && <SessionIcon tab={tab} mark={mark} size={14} />}
                <span className="truncate">{tabName(tab)}</span>
              </Tabs.Tab>
              <button
                type="button"
                aria-label={`Close ${tabName(tab)}`}
                title="Close session"
                tabIndex={tab.id === current.id ? 0 : -1}
                onClick={() => onCloseTab(tab)}
                className="pointer-events-none absolute top-1/2 right-1.75 grid size-4.5 -translate-y-1/2 place-items-center rounded-sm border-0 bg-transparent p-0 text-ink-3 opacity-0 outline-none after:absolute after:-inset-0.75 group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 hover:text-ink focus-visible:opacity-100 focus-visible:shadow-focus"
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

function SessionActions(props: Props) {
  const { bot, tab } = props;
  const busy = props.live !== null;
  const offline = props.link !== "open";
  const [renaming, setRenaming] = useState<string | null>(null);
  return (
    <>
      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        <SessionMenu
          tab={tab}
          disabled={offline || bot.state === "deleting"}
          onDelete={props.onDeleteTab}
          trigger={<IconButton icon={MoreHorizontalIcon} iconSize={22} label="Session actions" />}
        >
          {!tab.main && (
            <MenuItem icon={PencilEdit02Icon} onSelect={() => setRenaming(tab.title)} disabled={offline}>Rename session</MenuItem>
          )}
          <MenuItem icon={MessageAdd01Icon} onSelect={props.onFresh} disabled={busy || bot.state !== "ready"}>New conversation</MenuItem>
          <Submenu icon={MessageMultiple01Icon} label="All sessions" width={240}>
            {props.sessions.map(({ tab: session, mark }) => (
              <MenuItem
                key={session.id}
                disabled={session.closedAt !== null && offline}
                checked={session.id === tab.id}
                lead={<SessionIcon tab={session} mark={mark} />}
                onSelect={() => session.id !== tab.id && props.onOpenTab(session.id)}
              >
                {tabName(session)}
              </MenuItem>
            ))}
          </Submenu>
        </SessionMenu>
        <IconButton
          icon={ComputerTerminal01Icon}
          label={tab.view === "terminal" ? "Back to chat" : "Open in terminal"}
          aria-pressed={tab.view === "terminal"}
          onClick={() => props.onView(tab.view === "terminal" ? "chat" : "terminal")}
          disabled={offline || bot.state !== "ready" || tab.view === "returning" || (tab.view !== "terminal" && busy)}
        />
        <IconButton icon={InformationCircleIcon} label="Bot info" aria-pressed={props.info} onClick={props.onInfo} />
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

function Conversation(props: Props) {
  const { bot, tab, messages, pending, live, link, onSend } = props;
  const { closing, reveal } = useReplyTransition(live);
  const writing = live ?? (closing && !messages.some((m) => m.role === "bot" && m.turn === closing.turn.id) ? closing : null);
  const answer = useCallback((text: string) => onSend(text, []), [onSend]);
  const models = props.catalogs[tab.harness] ?? [];
  const scroller = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const scroll = useRef(new ConversationScroll());
  const reading = useRef<Element | null>(null);
  const [newContent, setNewContent] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const busy = live !== null;
  const lastWake = useRef(0);
  useEffect(() => {
    if (bot.online) lastWake.current = 0;
  }, [bot.online]);

  function composing() {
    if (bot.paused || bot.waiting !== undefined || bot.state !== "ready" || busy || link !== "open" || document.hidden) return;
    const now = Date.now();
    if (now - lastWake.current < (bot.online ? 5_000 : RING_AGAIN_MS)) return;
    lastWake.current = now;
    props.onWake();
  }

  const terminal = tab.view === "terminal" && !!tab.ticket;
  const actions = useAbilityActions(bot.id, props.infoSeq);
  const [picking, setPicking] = useState(false);
  const offline = link !== "open";
  const making = bot.state === "making";
  const empty = bot.state !== "failed" && !conversationStarted(messages) && pending.length === 0 && !busy;

  /** `/model` and `/effort` act here, as in Claude Code, so the Desk knows the model the tab runs on. */
  function command(text: string): boolean {
    const asked = modelCommand(text, models, tab, bot.efforts);
    if (asked === null) return false;
    if (asked.kind === "pick") setPicking(true);
    else props.onModel(asked.model, asked.effort, tab.harness);
    return true;
  }

  const jumpToLatest = useCallback(() => {
    scroll.current.following = true;
    reading.current = null;
    setNewContent(false);
    const el = scroller.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    scroll.current.measure(el);
  }, []);

  const latest = messages.at(-1);
  useLayoutEffect(() => {
    if (!scroll.current.following && latest?.role && latest.role !== "owner") setNewContent(true);
  }, [latest?.id, latest?.role, latest?.text]);

  useLayoutEffect(() => {
    if (!scroll.current.following && (writing?.draft || writing?.steps.length)) setNewContent(true);
  }, [writing?.draft, writing?.steps]);

  useLayoutEffect(() => {
    if (scroll.current.following) jumpToLatest();
  }, [jumpToLatest, latest?.id, live?.turn.id, pending.length]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (scroll.current.following) {
        followConversation(el, reading.current);
        if (reading.current && !atBottom(el)) scroll.current.following = false;
      } else if (atBottom(el)) {
        jumpToLatest();
      }
      scroll.current.measure(el);
      updateScrollFade(el);
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [jumpToLatest]);

  useEffect(() => {
    const el = top.current;
    if (!el || props.complete) return;
    const observer = new IntersectionObserver(async ([entry]) => {
      if (!entry?.isIntersecting || loadingOlder) return;
      const box = scroller.current!;
      const first = el.nextElementSibling;
      const before = first?.getBoundingClientRect().top;
      setLoadingOlder(true);
      await props.onOlder().finally(() => setLoadingOlder(false));
      requestAnimationFrame(() => {
        if (first?.isConnected && first !== el.nextElementSibling && before !== undefined) {
          box.scrollTop += first.getBoundingClientRect().top - before;
        }
      });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [props, loadingOlder]);

  const modelButton = (
    <button
      type="button"
      aria-label={`Model: ${modelName(models, tab.model)}${tab.effort ? `, ${effortLabel(tab.effort)} effort` : ""}`}
      onClick={() => setPicking(true)}
      disabled={offline}
      className="m-0 flex h-6.5 min-w-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2.5 py-0 font-sans text-13 text-ink-2 outline-none hover:bg-subtle hover:text-ink focus-visible:shadow-focus disabled:cursor-default disabled:opacity-45"
    >
      <HarnessLogo harness={tab.harness} size={14} />
      <span className="truncate">{modelName(models, tab.model)}</span>
      {tab.effort && <span className="text-ink-3">{effortLabel(tab.effort)}</span>}
      <Icon icon={ArrowDown01Icon} size={14} className="text-ink-3" />
    </button>
  );

  return (
    <>
      <ModelPicker
        open={picking}
        catalogs={props.catalogs}
        harness={tab.harness}
        harnesses={bot.harnesses ?? ["claude"]}
        botHarness={bot.harness ?? "claude"}
        running={tab.running}
        model={tab.model}
        effort={tab.effort}
        efforts={bot.efforts}
        onPick={props.onModel}
        onClose={() => setPicking(false)}
      />
      <div
        hidden={terminal}
        ref={scroller}
        data-new-content={newContent || undefined}
        className="conversation-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain"
        onClickCapture={(e) => {
          const target = e.target as Element;
          reading.current = target.closest(".process summary") ?? target.closest(".process");
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          const following = scroll.current.following;
          scroll.current.scrolled(el);
          if (!following && scroll.current.following) jumpToLatest();
          updateScrollFade(el);
        }}
      >
        <div className={cx("thread mx-auto flex flex-col gap-6 px-5 pt-2 pb-4 max-md:gap-5 max-md:px-1 max-md:pt-0", empty && "h-full")}>
          <div ref={top} className="min-h-px text-center text-13 text-ink-3">
            {!props.complete && messages.length > 0 && loadingOlder ? "Loading…" : null}
          </div>
          {empty && <Empty bot={bot} main={tab.main} />}
          {!empty && messages.map((m) => (
            <Message key={m.id} message={m} reveal={m.role === "bot" && m.turn === reveal?.turn ? reveal : undefined} onAnswer={answer} offline={offline} active={!m.card || m.card.ability === BUILT_IN || actions.active.includes(m.card.ability)} />
          ))}
          {pending.map((p) => (
            <div key={p.clientId} className="owner flex max-w-[min(88%,560px)] flex-col items-end gap-1.5 self-end">
              <Attachments items={p.attachments} />
              {p.text && <div className={cx(OWNER_BUBBLE, p.failed ? "shadow-[inset_0_0_0_1px_var(--color-bad)]" : "opacity-70")}>{p.text}</div>}
              <p className="m-0 text-12 text-ink-3">
                {p.failed ? (
                  <>
                    <span className="text-bad">{p.failed}</span>{" "}
                    <button type="button" className="m-0 cursor-pointer border-0 bg-transparent p-0 font-sans text-12 font-medium text-ink underline underline-offset-3" onClick={() => props.onResend(p)}>
                      Retry
                    </button>
                  </>
                ) : (
                  "Sending…"
                )}
              </p>
            </div>
          ))}
          {writing && <LiveTurn key={writing.turn.id} bot={bot} live={writing} running={props.running} reveal={writing.turn.id === reveal?.turn ? reveal : undefined} />}
        </div>
      </div>
      <div hidden={terminal} className="relative z-10 h-0 shrink-0" aria-live="polite">
        {newContent && (
          <button
            type="button"
            onClick={jumpToLatest}
            className="absolute bottom-3 left-1/2 inline-flex h-9 -translate-x-1/2 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-white pr-4 pl-3 font-sans text-13 font-medium whitespace-nowrap text-ink shadow-[0_0_0_1px_var(--color-line),0_3px_12px_rgb(0_0_0/0.10)] outline-none hover:bg-canvas focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink/40 motion-safe:transition-[translate,opacity] motion-safe:starting:translate-y-1 motion-safe:starting:opacity-0"
          >
            <Icon icon={ArrowDown02Icon} size={16} />
            New content
          </button>
        )}
      </div>
      {bot.state === "failed" && (
        <Banner tone="bad" action={<Button size="sm" onClick={props.onRetry}>Try again</Button>}>
          Its computer could not be set up.
        </Banner>
      )}
      {terminal && (
        <Suspense fallback={<div className="terminal-view" />}>
          <TerminalView ticket={tab.ticket!} harness={tab.harness} onBack={() => props.onView("chat")} />
        </Suspense>
      )}
      {tab.view === "returning" && <Banner>Bringing what was said in the terminal into the chat…</Banner>}
      {props.notice && (
        <Banner action={<Button size="sm" variant="ghost" onClick={props.onNotice}>OK</Button>}>
          {props.notice}
        </Banner>
      )}
      {!terminal && (
        <Composer
          bot={bot.id}
          draft={tab.id}
          commands={props.commands}
          actions={actions}
          onCommand={command}
          onCompose={composing}
          offline={offline || bot.state === "deleting"}
          placeholder={making ? `${bot.name} is setting up…` : link === "offline" ? "Offline. Reconnecting…" : "Ask anything, / for commands"}
          locked={making}
          busy={busy}
          model={modelButton}
          onSend={props.onSend}
          onStop={props.onStop}
        />
      )}
    </>
  );
}

const OWNER_BUBBLE = "max-w-full rounded-[19px] bg-subtle px-4 py-2 text-15 leading-[1.5] whitespace-pre-wrap [overflow-wrap:anywhere]";

/** What an empty tab shows: the computer being set up, a new bot ready for its first message, or a new line of work. */
function Empty({ bot, main }: { bot: BotView; main: boolean }) {
  const [title, body] =
    bot.state === "making"
      ? ["Setting up its computer", `This takes about half a minute. You can leave this page; ${bot.name} keeps going.`]
      : main
        ? [`${bot.name} is ready`, "Tell it what to do. It works on its own computer and reports back here."]
        : ["A new line of work", `${bot.name} starts a fresh conversation here, beside its others.`];
  return (
    <div className="grid flex-1 place-items-center p-6">
      <div className="flex max-w-95 flex-col items-center text-center">
        <BotFace seed={bot.avatarSeed} image={bot.avatar} variant="illustration" />
        <h3 className="m-0 mt-4 text-18 font-semibold tracking-[-0.01em]">{title}</h3>
        <p className="m-0 mt-1.5 text-14 text-ink-2">{body}</p>
        {bot.state === "making" && (
          <div role="progressbar" aria-label="Setting up" className="mt-5 h-1 w-55 overflow-hidden rounded-full bg-subtle">
            <i className="block h-full w-[42%] animate-[setup_1.6s_ease-in-out_infinite] rounded-full bg-hat motion-reduce:animate-none" />
          </div>
        )}
      </div>
    </div>
  );
}

function Banner({ tone = "quiet", action, children }: { tone?: "quiet" | "bad"; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div role="status" className={cx("thread mx-auto mt-2 flex items-center gap-3 rounded-field px-3.5 py-2 text-13", tone === "bad" ? "bg-bad-soft text-bad-ink" : "bg-subtle text-ink-2")}>
      <span className="min-w-0 flex-1">{children}</span>
      {action}
    </div>
  );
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
const AbilityCard = lazy(() => import("./Cards").then((m) => ({ default: m.AbilityCard })).catch(() => ({
  default: ({ card }: { card: NonNullable<MessageView["card"]> }) => <p className="note">{cardLine(card)} · Reload to view card</p>,
})));

const Message = memo(function Message({ message, reveal, onAnswer, offline, active }: { active: boolean; message: MessageView; reveal?: ReplyMotion; onAnswer: (text: string) => void; offline: boolean }) {
  if (message.role === "divider") return <p className="divider">New conversation</p>;
  if (message.role === "note") return <p className="note">{linked(message.text)}</p>;
  if (message.role === "card" && message.card) {
    return (
      <Suspense fallback={<p className="note">{cardLine(message.card)}</p>}>
        <AbilityCard card={message.card} host={{ active, send: onAnswer, compose: (text) => window.dispatchEvent(new CustomEvent(COMPOSE, { detail: text })), offline }} />
      </Suspense>
    );
  }
  if (message.role === "owner")
    return (
      <div className="owner flex max-w-[min(88%,560px)] flex-col items-end gap-1.5 self-end">
        <Attachments items={message.attachments} />
        {message.text && (
          <div className={OWNER_BUBBLE}>
            <OwnerText text={message.text} />
          </div>
        )}
      </div>
    );
  return (
    <BotReply
      turn={message.turn}
      reveal={reveal}
      process={message.process}
      text={message.text}
      outcome={message.outcome}
    />
  );
});

function BotReply({ turn, process, text, status, startedAt, outcome, reveal }: {
  turn: string | null;
  reveal?: ReplyMotion;
  process: ProcessView | null;
  text: string;
  status?: string;
  startedAt?: number;
  outcome?: Outcome | null;
}) {
  const note = outcomeNote(outcome ?? null);
  const streaming = status !== undefined;
  if (!streaming && !text && !note && !process) return null;
  return (
    <article className="flex min-w-0 flex-col gap-1.5">
      {turn && (process || (streaming && !text)) && (
        <Process turn={turn} process={process} status={status} startedAt={startedAt} hasReply={!!text.trim() || !!note} />
      )}
      {text && <ReplyText streaming={streaming} reveal={reveal}>{text}</ReplyText>}
      {note && <p className={cx("m-0 text-13 [overflow-wrap:anywhere]", outcome?.kind === "stopped" ? "text-ink-3" : "text-bad")}>{note}</p>}
    </article>
  );
}

function OwnerText({ text }: { text: string }) {
  const c = leadingCommand(text);
  return c ? (
    <>
      <span className="command">{c.command}</span>
      {c.rest}
    </>
  ) : (
    <>{text}</>
  );
}

function outcomeNote(outcome: Outcome | null): string | null {
  switch (outcome?.kind) {
    case undefined:
    case "done":
      return null;
    case "stopped":
      return "Stopped.";
    case "error":
      if (workspaceUnauthorized(outcome.message) || outcome.message === CODEX_SIGN_IN) return CODEX_SIGN_IN;
      return `Error: ${outcome.message}`;
    case "interrupted":
      return outcome.lost ? "Interrupted: the bot's computer lost this message before it finished. Send it again if it still matters." : "Interrupted: the bot restarted before it finished.";
    case "in-terminal":
      return "This conversation is open in a terminal on the bot's computer. Close it there, or start a new conversation.";
    case "limited":
      return outcome.until === null ? "Usage limit reached." : `Usage limit reached; it resets at ${new Date(outcome.until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`;
  }
}

function progressLabel(bot: BotView, live: Live, running: number, writing: boolean): string {
  if (writing) return "Writing";
  if (live.steps.length) return "Working";
  if (live.turn.state === "queued") {
    if (bot.paused && !bot.online) return "Paused";
    if (running >= RUNNING_TABS) return `Waiting for ${running} running sessions`;
  }
  if (bot.online || live.turn.state === "started") return "Thinking";
  if (bot.waiting === undefined) return "Waking up";
  return bot.waiting === 1 ? "Waiting for your other bot" : `Waiting for ${bot.waiting} other bots`;
}

function LiveTurn({ bot, live, running, reveal }: { bot: BotView; live: Live; running: number; reveal?: ReplyMotion }) {
  const { steps, text } = liveReply(live);
  return (
    <BotReply
      turn={live.turn.id}
      reveal={reveal}
      process={steps.length ? { steps, omitted: 0 } : null}
      text={text}
      status={progressLabel(bot, live, running, !!text)}
      startedAt={live.turn.startedAt}
    />
  );
}

function Attachments({ items }: { items: AttachmentRef[] | undefined }) {
  if (!items?.length) return null;
  return (
    <div className="attachments">
      {items.map((a) =>
        /^image\/(png|jpeg|gif|webp)$/.test(a.mime) ? (
          <a key={a.key} className="thumb" href={attachmentUrl(a.key)} target="_blank" rel="noreferrer">
            <img src={attachmentUrl(a.key)} alt={a.name} loading="lazy" />
          </a>
        ) : (
          <a key={a.key} className="file" href={attachmentUrl(a.key)} download={a.name}>
            <FileIcon />
            <span className="file-name">{a.name}</span>
            <span className="file-size">{fileSize(a.size)}</span>
          </a>
        ),
      )}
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

/** The actions of the abilities installed on `bot`, read again whenever its settings change. */
const noOffers: ComposerOffers = { active: [], actions: [], skills: [] };

function useAbilityActions(bot: string, seq: number | undefined): ComposerOffers {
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

/** What the owner typed in each tab and has not sent, kept while the app runs. */
const drafts = new Map<string, string>();

function Composer(props: {
  bot: string;
  /** The tab whose draft this is. */
  draft: string;
  commands: Command[];
  /** The installed abilities' actions, each offered while the composer is empty, and their manual skills. */
  actions: ComposerOffers;
  /** Acts on a message the chat handles itself, and says whether it did. */
  onCommand: (text: string) => boolean;
  onCompose: () => void;
  offline: boolean;
  /** Shown in the empty box. */
  placeholder: string;
  /** The bot cannot take a message yet, such as while its computer is set up. */
  locked: boolean;
  busy: boolean;
  /** The model picker, in the box's bottom bar. */
  model: React.ReactNode;
  onSend: (text: string, attachments: AttachmentRef[]) => void;
  onStop: () => void;
}) {
  const { busy } = props;
  const offline = props.offline || props.locked;
  const [text, setText] = useState(() => drafts.get(props.draft) ?? "");
  const [question, setQuestion] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const offered = dismissed === text ? null : suggest(props.commands, text);
  const offering = offered !== null && offered.length > 0;
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const touch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
  const uploading = uploads.some((u) => u.ref === null && u.error === null);
  const ready = !offline && !uploading && uploads.every((u) => u.ref) && (text.trim() !== "" || uploads.length > 0);

  useEffect(() => {
    const onCompose = (event: Event) => {
      setText(String((event as CustomEvent<string>).detail));
      area.current?.focus();
    };
    window.addEventListener(COMPOSE, onCompose);
    return () => window.removeEventListener(COMPOSE, onCompose);
  }, []);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  useEffect(() => () => uploads.forEach((u) => u.preview && URL.revokeObjectURL(u.preview)), []);

  useEffect(() => {
    if (text) drafts.set(props.draft, text);
    else drafts.delete(props.draft);
  }, [props.draft, text]);

  function patch(id: string, change: Partial<Upload>) {
    setUploads((all) => all.map((u) => (u.id === id ? { ...u, ...change } : u)));
  }

  function add(files: File[]) {
    if (files.length === 0) return;
    const why = attachmentProblem([...uploads.map((u) => u.file), ...files]);
    setProblem(why);
    if (why) return;
    props.onCompose();
    const added = files.map(newUpload);
    setUploads((all) => [...all, ...added]);
    for (const u of added) {
      uploadFile(props.bot, u.file, (progress) => patch(u.id, { progress }))
        .then((ref) => patch(u.id, { ref, progress: 1 }))
        .catch((error: Error) => patch(u.id, { error: error.message }));
    }
  }

  function remove(u: Upload) {
    if (u.preview) URL.revokeObjectURL(u.preview);
    setUploads((all) => all.filter((x) => x.id !== u.id));
    setProblem(null);
  }

  function pick(command: Command) {
    setText(`/${command.name} `);
    setActive(0);
    area.current?.focus();
  }

  function submit() {
    if (!ready) return;
    if (uploads.length === 0 && props.onCommand(text.trim())) {
      setText("");
      setQuestion(null);
      return;
    }
    props.onSend(text.trim(), uploads.map((u) => u.ref!));
    setText("");
    setQuestion(null);
    setUploads([]);
    setProblem(null);
  }

  return (
    <form
      className={cx(
        "thread composer mx-auto mt-2 flex flex-col border-0 border-t border-solid border-line bg-white pt-3.5 transition-[border-color,box-shadow]",
        "max-md:w-full max-md:gap-2 max-md:px-3 max-md:pb-[calc(--spacing(2.5)+env(safe-area-inset-bottom))]",
        "md:mb-[calc(--spacing(5)+env(safe-area-inset-bottom))] md:gap-3 md:rounded-[22px] md:border md:border-line-2 md:px-3.5 md:pb-2.5 md:shadow-[0_2px_6px_rgb(0_0_0/0.025)] md:focus-within:border-ink/25 md:focus-within:shadow-[0_2px_10px_rgb(0_0_0/0.05)]",
        props.locked && "opacity-55",
      )}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {(uploads.length > 0 || problem) && (
        <div className="tray">
          {problem && <p className="tray-problem">{problem}</p>}
          {uploads.map((u) => (
            <div key={u.id} className={`chip${u.error ? " failed" : ""}`} title={u.error ?? u.file.name}>
              {u.preview ? <img src={u.preview} alt="" /> : <FileIcon />}
              <span className="chip-text">
                <span className="file-name">{u.file.name}</span>
                <span className="file-size">{u.error ? "Not uploaded" : u.ref ? fileSize(u.file.size) : `${Math.round(u.progress * 100)}%`}</span>
              </span>
              {!u.ref && !u.error && <span className="chip-progress" style={{ width: `${u.progress * 100}%` }} />}
              <button type="button" className="chip-remove" aria-label={`Remove ${u.file.name}`} onClick={() => remove(u)}>
                ×
              </button>
            </div>
          ))}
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
              disabled={offline}
              onClick={() => {
                const effect = a.do;
                if ("send" in effect) return props.onSend(effect.send, []);
                if ("open" in effect) return void window.open(effect.open, "_blank", "noopener");
                if ("skill" in effect) {
                  if (effect.input) return props.onSend(`/${effect.skill} ${effect.input}`, []);
                  setText(`/${effect.skill} `);
                  setQuestion(props.actions.skills.find((s) => s.name === effect.skill)?.ask ?? null);
                } else setText(effect.compose);
                area.current?.focus();
              }}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}
      {offering && (
        <ul className="commands" role="listbox" aria-label="Commands">
          {offered.map((c, i) => (
            <li key={c.name} role="option" aria-selected={!touch && i === active}>
              <button
                type="button"
                className={!touch && i === active ? "active" : ""}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(c)}
                ref={(el) => {
                  if (i === active) el?.scrollIntoView({ block: "nearest" });
                }}
              >
                <span className="command-name">/{c.name}</span>
                {c.description && <span className="command-description">{c.description}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      <textarea
        ref={area}
        rows={1}
        value={text}
        disabled={offline}
        placeholder={props.placeholder}
        name="message"
        aria-label="Message"
        className="m-0 block max-h-50 min-h-6 w-full resize-none border-0 bg-transparent px-1 py-0.5 font-sans text-15 leading-[1.6] text-ink outline-none placeholder:text-ink-3 disabled:bg-transparent max-md:text-14"
        onChange={(e) => {
          if (e.target.value) props.onCompose();
          setText(e.target.value);
          setActive(0);
        }}
        onPaste={(e) => {
          const files = [...e.clipboardData.files];
          if (files.length) {
            e.preventDefault();
            add(files);
          }
        }}
        onKeyDown={(e) => {
          if (offering && !e.nativeEvent.isComposing) {
            const move = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
            if (move) {
              e.preventDefault();
              setActive((active + move + offered.length) % offered.length);
              return;
            }
            const chosen = offered[Math.min(active, offered.length - 1)]!;
            const complete = text === `/${chosen.name}`;
            if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !complete)) {
              e.preventDefault();
              pick(chosen);
              return;
            }
            if (e.key === "Escape") {
              e.preventDefault();
              setDismissed(text);
              return;
            }
          }
          if (e.key === "Enter" && !e.shiftKey && !touch && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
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
          onClick={() => picker.current?.click()}
          className="-ml-px not-hover:text-ink-3/80"
        />
        <span className="flex-1" />
        {props.model}
        {busy ? (
          <button type="button" onClick={props.onStop} aria-label="Stop" title="Stop" className="m-0 grid size-7 shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-ink p-0 text-white outline-none hover:bg-ink/90 focus-visible:shadow-focus">
            <span className="block size-2.5 rounded-[2px] bg-white" />
          </button>
        ) : (
          <button aria-label="Send" title="Send" disabled={!ready} className="m-0 grid size-7 shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-ink p-0 text-white outline-none hover:bg-ink/90 focus-visible:shadow-focus disabled:cursor-default disabled:bg-ink/65 disabled:opacity-100">
            <Icon icon={ArrowUp02Icon} size={19} strokeWidth={2} />
          </button>
        )}
      </div>
    </form>
  );
}
