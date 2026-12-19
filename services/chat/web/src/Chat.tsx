import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowUp02Icon,
  Cancel01Icon,
  Clock01Icon,
  ComputerIcon,
  FlashIcon,
  InformationCircleIcon,
  MessageAdd01Icon,
  PencilEdit02Icon,
  PlusSignIcon,
} from "@hugeicons/core-free-icons";
import { Suspense, lazy, memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { MessageText } from "./MessageText";
import { type AttachmentRef, type BotView, type Catalogs, type Command, type MessageView, type Outcome, type ProcessStep, type TabView, TAB_TITLE_LIMIT, attachmentProblem } from "../../src/clientwire";
import { leadingCommand, suggest } from "./commands";
import { RING_AGAIN_MS, RUNNING_TABS } from "../../src/model";
import { CODEX_SIGN_IN, type HarnessId, workspaceUnauthorized } from "../../src/wire";
import { ModelPicker } from "./ModelPicker";

import { effortLabel, modelCommand, modelName } from "./models";
import { composerOffers } from "./api";
import { cardLine } from "../../src/catalog";
import { BUILT_IN } from "../../src/abilityFormat";
import type { ComposerOffers } from "../../src/abilities";
import type { LinkState } from "./socket";
import { Process } from "./Process";
import { Spinner } from "./ui/spinner";
import { BotFace } from "./ui/avatar";
import { Button } from "./ui/button";
import { cx } from "./ui/cx";
import { Dialog } from "./ui/dialog";
import { Input } from "./ui/field";
import { Icon, type IconData } from "./ui/icon";
import { HarnessLogo } from "./ui/logos";
import { Menu, MenuItem, MenuSeparator } from "./ui/menu";
import { type Live, type Mark, type Pending, conversationStarted } from "./store";
import { type Upload, attachmentUrl, fileSize, newUpload, uploadFile } from "./uploads";

interface Props {
  bot: BotView;
  tab: TabView;
  /** The bot's open tabs, each with what its mark in the tab bar says. */
  tabs: { tab: TabView; mark: Mark }[];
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
  link: LinkState;
  complete: boolean;
  onBack: () => void;
  info: boolean;
  onInfo: () => void;
  onTab: (id: string) => void;
  onNewTab: () => void;
  onRename: (title: string) => void;
  onClose: () => void;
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

export function Chat(props: Props) {
  const { bot, tab, messages, pending, live, link, onSend } = props;
  const answer = useCallback((text: string) => onSend(text, []), [onSend]);
  const models = props.catalogs[tab.harness] ?? [];
  const scroller = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const busy = live !== null;
  const lastWake = useRef(0);
  useEffect(() => {
    if (bot.online) lastWake.current = 0;
  }, [bot.online]);

  function composing() {
    if (bot.online || bot.paused || bot.waiting !== undefined || bot.state !== "ready" || busy || link !== "open" || document.hidden) return;
    const now = Date.now();
    if (now - lastWake.current < RING_AGAIN_MS) return;
    lastWake.current = now;
    props.onWake();
  }

  const terminal = tab.view === "terminal" && !!tab.ticket;
  const actions = useAbilityActions(bot.id, props.infoSeq);
  const tabBar = useRef<HTMLElement>(null);
  useEffect(() => {
    tabBar.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [tab.id, props.tabs.length]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const waitsPaused = busy && bot.paused && !bot.online && live.turn.state === "queued";
  const progress = !busy
    ? ""
    : live.turn.state === "queued" && props.running >= RUNNING_TABS
      ? `Waiting: ${props.running} tabs are running`
      : bot.online || live.turn.state === "started"
        ? "Working…"
        : bot.waiting === undefined
          ? "Waking…"
          : bot.waiting === 1
            ? "Waiting for your other bot"
            : `Waiting for ${bot.waiting} other bots`;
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

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  });

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (stuck.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const el = top.current;
    if (!el || props.complete) return;
    const observer = new IntersectionObserver(async ([entry]) => {
      if (!entry?.isIntersecting || loadingOlder) return;
      const box = scroller.current!;
      const before = box.scrollHeight;
      setLoadingOlder(true);
      await props.onOlder().finally(() => setLoadingOlder(false));
      requestAnimationFrame(() => (box.scrollTop += box.scrollHeight - before));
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
      className="m-0 flex h-7.5 min-w-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2 font-sans text-13 text-ink-2 outline-none hover:bg-subtle hover:text-ink focus-visible:shadow-focus disabled:cursor-default disabled:opacity-45"
    >
      <HarnessLogo harness={tab.harness} size={14} />
      <span className="truncate">{modelName(models, tab.model)}</span>
      {tab.effort && <span className="text-ink-3">{effortLabel(tab.effort)}</span>}
      <Icon icon={ArrowDown01Icon} size={14} className="text-ink-3" />
    </button>
  );

  return (
    <section className="chat flex h-full min-h-0 flex-col bg-white font-sans text-15 text-ink antialiased" aria-label={`Chat with ${bot.name}`}>
      <header className="flex h-12.25 shrink-0 items-end gap-0.5 border-0 border-b border-solid border-line pr-2.5 pl-3 pt-[env(safe-area-inset-top)] max-md:pl-1.5">
        <HeadButton icon={ArrowLeft01Icon} label="All bots" onClick={props.onBack} className="mb-2 md:hidden" />
        <nav ref={tabBar} role="tablist" aria-label="Tabs" className="flex min-w-0 items-end gap-0.5 overflow-x-auto [scrollbar-width:none]">
          {props.tabs.map(({ tab: t, mark: tabMark }) => {
            const mark = making && t.main ? "running" : t.id === tab.id && tabMark === "unread" ? null : tabMark;
            return t.id === tab.id ? (
              <Menu
                key={t.id}
                width={210}
                trigger={<TabButton tab={t} mark={mark} selected />}
              >
                {!t.main && (
                  <MenuItem icon={PencilEdit02Icon} onSelect={() => setRenaming(t.title)} disabled={offline}>
                    Rename tab
                  </MenuItem>
                )}
                <MenuItem icon={MessageAdd01Icon} onSelect={props.onFresh} disabled={busy || bot.state !== "ready"}>
                  New conversation
                </MenuItem>
                {!t.main && (
                  <>
                    <MenuSeparator />
                    <MenuItem icon={Cancel01Icon} onSelect={props.onClose} disabled={offline}>
                      Close tab
                    </MenuItem>
                  </>
                )}
              </Menu>
            ) : (
              <TabButton key={t.id} tab={t} mark={mark} selected={false} onClick={() => props.onTab(t.id)} />
            );
          })}
          <HeadButton icon={PlusSignIcon} label="New tab" size={16} onClick={props.onNewTab} disabled={offline || bot.state === "deleting"} className="mb-1.5" />
        </nav>
        <span className="flex-1" />
        <HeadButton
          icon={ComputerIcon}
          label={tab.view === "terminal" ? "Back to chat" : "Open in terminal"}
          pressed={tab.view === "terminal"}
          onClick={() => props.onView(tab.view === "terminal" ? "chat" : "terminal")}
          disabled={offline || bot.state !== "ready" || tab.view === "returning" || (tab.view !== "terminal" && busy)}
          className="mb-2"
        />
        <HeadButton icon={InformationCircleIcon} label="Bot info" pressed={props.info} onClick={props.onInfo} className="mb-2" />
      </header>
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
      <Dialog
        open={renaming !== null}
        onOpenChange={(open) => !open && setRenaming(null)}
        title="Rename tab"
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
          <Input value={renaming ?? ""} maxLength={TAB_TITLE_LIMIT} onChange={(e) => setRenaming(e.target.value)} aria-label="Tab name" autoFocus />
        </form>
      </Dialog>
      <div
        hidden={terminal}
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        onScroll={(e) => {
          const el = e.currentTarget;
          stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
      >
        <div className={cx("mx-auto flex w-full max-w-[820px] flex-col gap-4.5 px-7 pt-7 pb-2 max-md:px-4 max-md:pt-5", empty && "h-full")}>
          <div ref={top} className="min-h-px text-center text-13 text-ink-3">
            {!props.complete && messages.length > 0 && loadingOlder ? "Loading…" : null}
          </div>
          {empty && <Empty bot={bot} main={tab.main} />}
          {!empty && messages.map((m) => (
            <Message key={m.id} message={m} bot={bot} onAnswer={answer} offline={offline} active={!m.card || m.card.ability === BUILT_IN || actions.active.includes(m.card.ability)} />
          ))}
          {pending.map((p) => (
            <div key={p.clientId} className="flex max-w-[520px] flex-col items-end gap-1.5 self-end">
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
          {live && !waitsPaused && <LiveTurn live={live} label={progress} />}
        </div>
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
    </section>
  );
}

const OWNER_BUBBLE = "rounded-xl bg-subtle px-4 py-2.5 text-15 leading-[1.6] whitespace-pre-wrap [overflow-wrap:anywhere]";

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
        <span aria-hidden="true" className="grid size-12 place-items-center overflow-hidden rounded-[14px] border border-solid border-line bg-subtle text-18 font-semibold text-ink-2">
          <BotFace name={bot.name} image={bot.avatar} />
        </span>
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

function TabButton({ tab, mark, selected, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { tab: TabView; mark: Mark; selected: boolean }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      title={tabName(tab)}
      className={cx(
        "-mb-px m-0 flex max-w-50 shrink-0 cursor-pointer items-center gap-2 border-0 border-b-2 border-solid bg-transparent px-3 pt-2 pb-2.5 font-sans text-13 outline-none focus-visible:text-ink",
        selected ? "border-ink font-medium text-ink" : "border-transparent text-ink-3 hover:text-ink-2",
      )}
      {...props}
    >
      {mark === "running" ? (
        <Spinner />
      ) : tab.automation ? (
        <Icon icon={tab.openedBy === "rule" ? FlashIcon : Clock01Icon} size={12} label={tab.openedBy === "rule" ? "Opened by a rule" : "Opened by a routine"} />
      ) : null}
      <span className="truncate">{tabName(tab)}</span>
      {mark && mark !== "running" && <span aria-label={MARK_LABEL[mark]} className={cx("size-1.75 shrink-0 rounded-full", mark === "question" ? "bg-attn" : mark === "unread" ? "bg-ink" : "shadow-[inset_0_0_0_1.5px_var(--color-ink-3)]")} />}
    </button>
  );
}

function HeadButton({ icon, label, pressed, size = 18, className, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconData; label: string; pressed?: boolean; size?: number }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      className={cx(
        "m-0 grid size-7.5 shrink-0 cursor-pointer place-items-center rounded-md border-0 p-0 outline-none hover:bg-subtle hover:text-ink focus-visible:shadow-focus disabled:cursor-default disabled:bg-transparent disabled:opacity-45",
        pressed ? "bg-subtle text-ink" : "bg-transparent text-ink-2",
        className,
      )}
      {...props}
    >
      <Icon icon={icon} size={size} />
    </button>
  );
}

function Banner({ tone = "quiet", action, children }: { tone?: "quiet" | "bad"; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div role="status" className={cx("mx-auto mt-2 flex w-[calc(100%-56px)] max-w-[820px] items-center gap-3 rounded-field px-3.5 py-2 text-13 max-md:w-[calc(100%-32px)]", tone === "bad" ? "bg-bad-soft text-bad-ink" : "bg-subtle text-ink-2")}>
      <span className="min-w-0 flex-1">{children}</span>
      {action}
    </div>
  );
}

const MARK_LABEL: Record<NonNullable<Mark>, string> = {
  question: "Asks you something",
  running: "Working",
  queued: "Waiting to run",
  unread: "New reply",
};

function tabName(tab: TabView): string {
  return tab.main ? "Main" : tab.title || "New tab";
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

const Message = memo(function Message({ message, bot, onAnswer, offline, active }: { active: boolean; message: MessageView; bot: BotView; onAnswer: (text: string) => void; offline: boolean }) {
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
      <div className="flex max-w-[520px] flex-col items-end gap-1.5 self-end">
        <Attachments items={message.attachments} />
        {message.text && (
          <div className={OWNER_BUBBLE}>
            <OwnerText text={message.text} />
          </div>
        )}
      </div>
    );
  const note = outcomeNote(message.outcome);
  return (
    <div className="flex flex-col gap-3">
      {message.process && message.turn && <Process turn={message.turn} process={message.process} />}
      {message.text && (
        <div className="flex gap-3">
          <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center overflow-hidden rounded-md border border-solid border-line bg-subtle text-12 font-semibold text-ink-2">
            <BotFace name={bot.name} image={bot.avatar} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-14 leading-[1.6] font-medium">
              {bot.name}
              <span className="ml-1.5 text-13 font-normal text-ink-3">{new Date(message.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}</span>
            </div>
            <div className="reply mt-0.5">
              <MessageText>{message.text}</MessageText>
            </div>
          </div>
        </div>
      )}
      {note && <p className={cx("m-0 text-13", message.outcome?.kind === "done" ? "text-ink-3" : "text-bad")}>{note}</p>}
    </div>
  );
});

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

/** A running turn: what it said and did so far, the text streaming in last, all as narration. Only its final reply,
 * once the turn ends, takes a bubble, because until then no text is known to be the reply. */
function LiveTurn({ live, label }: { live: Live; label: string }) {
  const steps = withDraft(live.steps, live.draft);
  return (
    <div className="flex flex-col gap-1.5" aria-live="polite">
      {steps.length > 0 && <Process turn={live.turn.id} process={{ steps, omitted: 0 }} live />}
      {steps.at(-1)?.kind !== "tool" && (
        <span className="flex items-center gap-2 text-14 text-ink-3">
          <Spinner />
          {label}
        </span>
      )}
    </div>
  );
}

function withDraft(steps: ProcessStep[], draft: string): ProcessStep[] {
  if (!draft) return steps;
  const settled = steps.at(-1)?.kind === "text" ? steps.slice(0, -1) : steps;
  return [...settled, { kind: "text", text: draft }];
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
      className={cx("composer mx-auto mt-3 mb-[calc(--spacing(5)+env(safe-area-inset-bottom))] flex w-[calc(100%-56px)] max-w-[820px] flex-col gap-2 rounded-xl border border-solid border-line bg-white pt-3.5 pr-3.5 pb-2.5 pl-4 shadow-[0_1px_2px_rgb(28_25_23/0.04)] max-md:mb-[calc(--spacing(3)+env(safe-area-inset-bottom))] max-md:w-[calc(100%-24px)]", props.locked && "opacity-55")}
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
        className="m-0 block max-h-50 min-h-6 w-full resize-none border-0 bg-transparent px-0.5 py-0.5 font-sans text-15 leading-[1.6] text-ink outline-none placeholder:text-ink-3 disabled:bg-transparent max-sm:text-16"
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
      <div className="mt-2 flex items-center gap-1.5 text-ink-2">
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            add([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
        <button
          type="button"
          aria-label="Attach files"
          title="Attach files"
          disabled={offline}
          onClick={() => picker.current?.click()}
          className="m-0 -ml-1.5 grid size-7.5 cursor-pointer place-items-center rounded-md border-0 bg-transparent p-0 text-ink-2 outline-none hover:bg-subtle hover:text-ink focus-visible:shadow-focus disabled:cursor-default disabled:opacity-45"
        >
          <Icon icon={PlusSignIcon} size={18} />
        </button>
        <span className="flex-1" />
        {props.model}
        {busy ? (
          <button type="button" onClick={props.onStop} aria-label="Stop" title="Stop" className="m-0 grid size-8 cursor-pointer place-items-center rounded-full border-0 bg-ink p-0 text-white outline-none hover:bg-ink/90 focus-visible:shadow-focus">
            <span className="block size-2.5 rounded-[2px] bg-white" />
          </button>
        ) : (
          <button aria-label="Send" title="Send" disabled={!ready} className="m-0 grid size-8 cursor-pointer place-items-center rounded-full border-0 bg-ink p-0 text-white outline-none hover:bg-ink/90 focus-visible:shadow-focus disabled:cursor-default disabled:bg-ink/45">
            <Icon icon={ArrowUp02Icon} size={16} strokeWidth={2} />
          </button>
        )}
      </div>
    </form>
  );
}
