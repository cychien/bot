import { CreditCardIcon, InboxIcon, Logout01Icon, PlusIcon, Settings01Icon, SidebarLeftIcon, SlidersHorizontalIcon } from "@hugeicons/core-free-icons";
import { type ReactNode, useState } from "react";
import { BotList } from "./BotList";
import { needsInstallation } from "./notifications";
import { PANEL_CLOSE_MS } from "./Shell";
import type { SettingsPath } from "./SharedSettings";
import type { LinkState } from "./socket";
import type { MessageTarget, State } from "./store";
import type { Setup } from "./setup";
import { NoBots, Welcome } from "./Welcome";
import { cx } from "./ui/cx";
import { IconButton } from "./ui/button";
import { Icon } from "./ui/icon";
import { Lockup } from "./ui/mark";
import { Menu, MenuItem } from "./ui/menu";
import { Swap, useLinger } from "./ui/motion";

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
  onOpen: (bot: string, target?: MessageTarget) => void;
  onOrder: (bots: string[]) => void;
  onPage: (path: SettingsPath | "/inbox") => void;
  onNew: () => void;
  onCollapse: () => void;
  onSignOut: () => void;
}

const FOOTER_BUTTON = "bg-transparent text-ink-2 enabled:hover:bg-ink/[0.04] aria-[current=page]:bg-ink/[0.065] aria-[current=page]:text-ink";

export function Sidebar({ state, loaded, link, narrow, selected, collapsed, page, setup, locked, onHome, onOpen, onOrder, onPage, onNew, onCollapse, onSignOut }: SidebarProps) {
  const shown = useLinger(!collapsed, PANEL_CLOSE_MS);
  const toggle = (
    <IconButton
      icon={SidebarLeftIcon}
      label={collapsed ? "Show sidebar" : "Hide sidebar"}
      iconSize={15}
      onClick={onCollapse}
      className={cx(SIDE_ICON, collapsed && "fixed left-[max(--spacing(4),var(--lights))] z-20 animate-fade-in", collapsed && (selected ? "top-2" : "top-[max(--spacing(2),calc(--spacing(3.5)-var(--title-bar)))]"))}
    />
  );

  return (
    <>
      {collapsed && toggle}
      {shown && (
        <aside data-glide="from-left" data-leaving={collapsed || undefined} inert={collapsed} className="sidebar flex min-h-0 min-w-0 flex-col border-0 border-r border-solid border-line bg-surface font-sans text-15 text-ink antialiased max-md:border-r-0">
          <header className="flex h-[calc(--spacing(10)+var(--inset-top))] shrink-0 items-center justify-between pr-2.5 pl-[max(--spacing(4),var(--lights))] pt-[var(--inset-top)]">
            <button type="button" aria-label="Bucky home" onClick={onHome} className="rounded-md border-0 bg-transparent p-0.5 outline-none focus-visible:shadow-focus">
              <Lockup />
            </button>
            <div className="mr-1 flex items-center gap-0.5">
              <IconButton icon={PlusIcon} label="New bot" iconSize={15} onClick={onNew} disabled={locked} className={SIDE_ICON} />
              {!narrow && !collapsed && toggle}
            </div>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-[calc(--spacing(4)+env(safe-area-inset-bottom))]">
            {link === "offline" && <SideNote>Offline. Showing what was loaded.</SideNote>}
            <InstallHint />
            <nav aria-label="Bots" className="bot-list mt-5 grid grid-cols-1 gap-1 first:mt-2">
              {!loaded || (state.seq === null && state.bots.length === 0) ? (
                <p role="status" className="shimmer m-0 w-fit px-2.5 py-2 text-14 text-ink-3">Loading bots</p>
              ) : narrow && locked ? (
                <Welcome offline={link !== "open"} setup={setup} onMake={onNew} />
              ) : narrow && state.bots.length === 0 ? (
                <NoBots onMake={onNew} />
              ) : locked && state.bots.length === 0 ? (
                <p className="mx-2.5 my-2 text-14 text-ink-3">Create your first bot</p>
              ) : (
                <BotList state={state} selected={selected} disabled={locked} offline={link !== "open"} onOpen={onOpen} onOrder={onOrder} />
              )}
            </nav>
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
              <InboxCount needs={state.needs.length} unread={state.inboxUnread} />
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
      )}
    </>
  );
}

/** The Inbox row's end: how many things need the owner, else a dot for new results. */
function InboxCount({ needs, unread }: { needs: number; unread: number }) {
  const [shown, setShown] = useState(needs);
  if (needs > 0 && needs !== shown) setShown(needs);
  const count = needs > 0;
  const dot = !count && unread > 0;
  return (
    <span className="ml-auto grid place-items-center *:[grid-area:1/1]">
      <span
        role={count ? "img" : undefined}
        aria-label={count ? `${needs} need you` : undefined}
        aria-hidden={!count}
        className={cx(LEAVES, "min-w-4 overflow-hidden rounded-full bg-attn px-1 text-center text-11 leading-4 font-medium text-white tabular-nums", !count && LEFT)}
      >
        <Swap roll text={shown > 99 ? "99+" : String(shown)} className="align-top" />
      </span>
      <span role={dot ? "img" : undefined} aria-label={dot ? "New results" : undefined} aria-hidden={!dot} title={dot ? "New results" : undefined} className={cx(LEAVES, "size-2 rounded-full bg-ok", !dot && LEFT)} />
    </span>
  );
}

const LEAVES = "transition-[scale,opacity] duration-150 motion-reduce:transition-opacity";
const LEFT = "scale-50 opacity-0";
const SIDE_ICON = "not-hover:text-ink-3/70 enabled:hover:bg-ink/[0.05]";
const ROW = "m-0 flex h-9 w-full items-center gap-2 rounded-md border-0 px-2.5 text-left text-ink outline-none focus-visible:shadow-focus";

function SideNote({ children }: { children: ReactNode }) {
  return <p className="mx-2 mt-3 mb-0 rounded-field bg-subtle px-3 py-2 text-13 text-ink-2">{children}</p>;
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
