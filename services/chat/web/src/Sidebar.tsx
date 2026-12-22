import { BubbleChatQuestionIcon, CreditCardIcon, GitPullRequestIcon, InboxIcon, Logout01Icon, Settings01Icon, SidebarLeftIcon, SlidersHorizontalIcon } from "@hugeicons/core-free-icons";
import { type ReactNode, useEffect, useState } from "react";
import { cardInbox, type BotView, type MessageView } from "../../src/clientwire";
import { cardLine } from "../../src/catalog";
import { ago } from "./ago";
import { needsInstallation } from "./notifications";
import type { SettingsPath } from "./SharedSettings";
import type { LinkState } from "./socket";
import { type State, liveTurn, markOf, openTabs, runningCount, visibleInChat } from "./store";
import type { Setup } from "./setup";
import { NoBots, Welcome } from "./Welcome";
import { cx } from "./ui/cx";
import { BotFace } from "./ui/avatar";
import { AddButton, IconButton } from "./ui/button";
import { Icon } from "./ui/icon";
import { Lockup } from "./ui/mark";
import { Menu, MenuItem } from "./ui/menu";

export interface SidebarProps {
  state: State;
  loaded: boolean;
  link: LinkState;
  narrow: boolean;
  selected: string | null;
  collapsed: boolean;
  page: SettingsPath | "/inbox" | "/library" | null;
  setup: Setup;
  /** The account has no harness yet: every page but its Welcome page is shut. */
  locked: boolean;
  onHome: () => void;
  onOpen: (bot: string, tab?: string) => void;
  onPage: (path: SettingsPath | "/inbox") => void;
  onNew: () => void;
  onCollapse: () => void;
  onSignOut: () => void;
}

const FOOTER_BUTTON = "bg-transparent text-ink-2 enabled:hover:bg-ink/[0.04] aria-[current=page]:bg-ink/[0.065] aria-[current=page]:text-ink";

export function Sidebar({ state, loaded, link, narrow, selected, collapsed, page, setup, locked, onHome, onOpen, onPage, onNew, onCollapse, onSignOut }: SidebarProps) {
  const now = useNow();
  const toggle = (
    <IconButton
      icon={SidebarLeftIcon}
      label={collapsed ? "Show sidebar" : "Hide sidebar"}
      iconSize={15}
      onClick={onCollapse}
      className={cx(SIDE_ICON, "not-hover:text-ink-3/70", collapsed && "fixed left-4 z-20", collapsed && (selected ? "top-2" : "top-3.5"))}
    />
  );
  if (collapsed) return toggle;

  return (
    <aside className="sidebar flex min-h-0 min-w-0 flex-col border-0 border-r border-solid border-line bg-surface font-sans text-15 text-ink antialiased max-md:border-r-0">
      <header className="flex h-[calc(--spacing(10)+env(safe-area-inset-top))] shrink-0 items-center justify-between pr-2.5 pl-4 pt-[env(safe-area-inset-top)]">
        <button type="button" aria-label="Bucky home" onClick={onHome} className="rounded-md border-0 bg-transparent p-0.5 outline-none focus-visible:shadow-focus">
          <Lockup />
        </button>
        {!narrow && toggle}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-[calc(--spacing(4)+env(safe-area-inset-bottom))]">
        {link === "offline" && <SideNote>Offline. Showing what was loaded.</SideNote>}
        <InstallHint />
        <SidebarSection title="Bots" compact action={<AddButton label="New bot" onClick={onNew} disabled={locked} className={SIDE_ICON} />}>
          {!loaded || (state.seq === null && state.bots.length === 0) ? (
            <p role="status" className="shimmer m-0 w-fit px-2.5 py-2 text-14 text-ink-3">Loading bots</p>
          ) : narrow && locked ? (
            <Welcome offline={link !== "open"} setup={setup} onMake={onNew} />
          ) : narrow && state.bots.length === 0 ? (
            <NoBots onMake={onNew} />
          ) : locked && state.bots.length === 0 ? (
            <p className="mx-2.5 my-2 text-14 text-ink-3">Create your first bot</p>
          ) : (
            state.bots.map((b) => (
              <BotRow key={b.id} now={now} state={state} bot={b} selected={b.id === selected} disabled={locked} onOpen={() => onOpen(b.id)} />
            ))
          )}
        </SidebarSection>
        {!locked && <NeedsYou state={state} onOpen={onOpen} />}
      </div>
      <footer className="grid shrink-0 grid-cols-[1fr_auto_auto] items-center gap-0.5 px-2.5 pt-2 pb-[calc(--spacing(2.5)+env(safe-area-inset-bottom))]">
        <button
          type="button"
          aria-current={page === "/inbox" ? "page" : undefined}
          disabled={locked}
          onClick={() => onPage("/inbox")}
          className={cx(FOOTER_BUTTON, ROW, "col-span-full text-13")}
        >
          <Icon icon={InboxIcon} size={17} />
          Inbox
          {state.inboxUnread > 0 && (
            <span aria-label={`${state.inboxUnread} unread`} className="ml-auto min-w-4 rounded-full bg-ink px-1 text-center text-11 leading-4 font-medium text-white tabular-nums">
              {state.inboxUnread > 99 ? "99+" : state.inboxUnread}
            </span>
          )}
        </button>
        <button
          type="button"
          aria-current={page === "/settings" ? "page" : undefined}
          disabled={locked}
          onClick={() => onPage("/settings")}
          className={cx(FOOTER_BUTTON, "mr-auto flex h-9 items-center gap-2 rounded-md border-0 px-2.5 text-13 whitespace-nowrap outline-none focus-visible:shadow-focus")}
        >
          <Icon icon={SlidersHorizontalIcon} size={17} />
          Global settings
        </button>
        <IconButton
          icon={CreditCardIcon}
          label="Billing"
          iconSize={17}
          aria-current={page === "/billing" ? "page" : undefined}
          disabled={locked}
          onClick={() => onPage("/billing")}
          className={cx(FOOTER_BUTTON, "size-7")}
        />
        <Menu
          side="top"
          align="end"
          width={160}
          trigger={<IconButton icon={Settings01Icon} label="Settings" iconSize={17} className="size-7 text-ink-2 data-popup-open:bg-subtle" />}
        >
          <MenuItem icon={Logout01Icon} onSelect={onSignOut}>Sign out</MenuItem>
        </Menu>
      </footer>
    </aside>
  );
}

const SIDE_ICON = "mr-1 enabled:hover:bg-ink/[0.05]";
const ROW = "m-0 flex h-9 w-full items-center gap-2 rounded-md border-0 px-2.5 text-left text-ink outline-none focus-visible:shadow-focus";

function SidebarSection({ title, count, action, compact, children }: { title: string; count?: number; action?: ReactNode; compact?: boolean; children: ReactNode }) {
  return (
    <nav aria-label={title} className="mt-5 first:mt-2">
      <div className={cx("flex h-8 items-center gap-1.5 pl-2.5", !compact && "mb-1")}>
        <h2 className="m-0 text-13 font-medium text-ink-2">{title}</h2>
        {count !== undefined && <span className="text-13 text-ink-3">{count}</span>}
        {action && <div className="ml-auto">{action}</div>}
      </div>
      <div className="grid grid-cols-1 gap-1">{children}</div>
    </nav>
  );
}

function NeedsYou({ state, onOpen }: Pick<SidebarProps, "state" | "onOpen">) {
  const waiting = state.tabs.flatMap((tab) => {
    if (tab.closedAt !== null) return [];
    const card = state.messages[tab.id]?.findLast((m) => {
      const kind = m.card && cardInbox(m.card);
      return kind === "question" || kind === "review";
    })?.card;
    return card ? [{ tab, card }] : [];
  });
  if (!waiting.length) return null;
  return (
    <SidebarSection title="Needs you" count={waiting.length}>
      {waiting.map(({ tab, card }) => (
        <button key={tab.id} type="button" className={cx(ROW, "min-w-0 bg-transparent text-14 hover:bg-subtle")} onClick={() => onOpen(tab.bot, tab.id)} title={cardLine(card)}>
          {card.card === "question" ? <Icon icon={BubbleChatQuestionIcon} size={16} className="text-hat-ink" /> : <Icon icon={GitPullRequestIcon} size={16} className="text-ok" />}
          <span className="truncate">{cardLine(card)}</span>
        </button>
      ))}
    </SidebarSection>
  );
}

function BotRow({ state, bot, selected, disabled, onOpen, now }: { now: number; state: State; bot: BotView; selected: boolean; disabled: boolean; onOpen: () => void }) {
  const tabs = openTabs(state, bot.id);
  const last = latest(state, bot.id);
  const working = runningCount(state, bot.id) || tabs.some((t) => liveTurn(state, t.id) !== null);
  const status = tabs.some((t) => markOf(state, t) === "question")
    ? "question"
    : bot.state === "making" || working
      ? "working"
      : null;
  const summary = lastLine(bot, working, last);
  const at = Math.max(last?.at ?? 0, ...tabs.map((t) => t.lastActivityAt));
  return (
    <button
      type="button"
      aria-current={selected ? "page" : undefined}
      onClick={onOpen}
      disabled={disabled}
      className={cx(
        "m-0 flex min-w-0 w-full cursor-pointer items-center gap-3 rounded-md border-0 px-2.5 py-2 text-left font-sans outline-none focus-visible:shadow-focus disabled:cursor-default disabled:bg-transparent disabled:opacity-100",
        selected ? "bg-ink/[0.065]" : "bg-transparent hover:bg-ink/[0.035]",
      )}
    >
      <span aria-hidden="true" className="relative grid size-9 shrink-0 place-items-center rounded-md">
        <BotFace seed={bot.avatarSeed} image={bot.avatar} variant="icon" />
        {status && (
          <span className="absolute -right-0.5 -bottom-0.5 grid rounded-full bg-surface p-0.5">
            <StatusBadge status={status} />
          </span>
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="flex-1 truncate text-14 leading-5 font-medium text-ink">{bot.name}</span>
          {at > 0 && <span className="text-11 text-ink-3">{ago(at, now)}</span>}
        </span>
        {summary && <span className="mt-0.5 block truncate text-12 leading-4.5 text-ink-3">{summary}</span>}
      </span>
    </button>
  );
}

function StatusBadge({ status }: { status: "working" | "question" }) {
  if (status === "working") {
    return (
      <svg width="12" height="12" viewBox="0 0 14 14" className="animate-[spin_1.1s_linear_infinite] motion-reduce:animate-none">
        <circle cx="7" cy="7" r="5" fill="none" stroke="var(--color-hat)" strokeWidth="2.2" strokeDasharray="20 12" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg width="12" height="12" viewBox="0 0 14 14">
      <circle cx="7" cy="7" r="4.5" fill="var(--color-attn)" />
    </svg>
  );
}

function SideNote({ children }: { children: ReactNode }) {
  return <p className="mx-2 mt-3 mb-0 rounded-field bg-subtle px-3 py-2 text-13 text-ink-2">{children}</p>;
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/** The newest message in any of a bot's open tabs. */
function latest(state: State, bot: string): MessageView | undefined {
  return openTabs(state, bot)
    .map((t) => state.messages[t.id]?.findLast(visibleInChat))
    .filter((m): m is MessageView => m !== undefined)
    .sort((a, b) => b.id - a.id)[0];
}

function lastLine(bot: BotView, working: number | boolean, last: MessageView | undefined): string {
  if (bot.state === "making") return "Setting up…";
  if (bot.state === "failed") return "Setup failed";
  if (bot.state === "deleting") return "Deleting…";
  if (working && !bot.online && bot.paused) return "Paused";
  if (working && !bot.online && bot.waiting !== undefined) return "Waiting…";
  if (typeof working === "number" && working > 1) return `${working} sessions working…`;
  return working ? "Working…" : preview(last);
}

function preview(message: MessageView | undefined): string {
  if (!message) return "";
  if (message.role === "divider") return "New conversation";
  if (message.role === "card") return message.card ? `${cardLine(message.card)}${message.card.outcome ? ` · ${message.card.outcome}` : ""}` : "";
  const words = message.text.replace(/\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)/g, "$1").replace(/[#*_`>]/g, "").replace(/\s+/g, " ").trim();
  const files = message.attachments?.length ?? 0;
  if (!words && message.outcome?.kind === "stopped") return "Stopped";
  const text = words || (files === 1 ? (message.attachments[0]!.mime.startsWith("image/") ? "Photo" : message.attachments[0]!.name) : files > 1 ? `${files} files` : "");
  return message.role === "owner" ? `You: ${text}` : text;
}

/** On an iPhone the app must be on the Home Screen before it can notify. */
function InstallHint() {
  const [hidden, setHidden] = useState(() => localStorage.getItem("install-hint") === "hidden");
  if (hidden || !needsInstallation()) return null;
  return (
    <p className="mx-2.5 mt-2 mb-0 flex items-start gap-3 rounded-field bg-subtle px-3 py-2 text-13 text-ink-2">
      <span className="flex-1">Add Bucky to your Home Screen: tap Share, then Add to Home Screen.</span>
      <button
        type="button"
        className="m-0 cursor-pointer border-0 bg-transparent p-0 font-sans text-13 font-medium text-ink"
        onClick={() => {
          localStorage.setItem("install-hint", "hidden");
          setHidden(true);
        }}
      >
        Dismiss
      </button>
    </p>
  );
}
