import { CreditCardIcon, InboxIcon, Logout01Icon, PlusIcon, Settings01Icon, SidebarLeftIcon, SlidersHorizontalIcon } from "@hugeicons/core-free-icons";
import { type ReactNode, useState } from "react";
import type { AnnouncementView } from "../../../gateway/src/announcementView";
import { AnnouncementCard } from "./Announcement";
import { BotList } from "./BotList";
import { needsInstallation } from "./notifications";
import { PANEL_CLOSE_MS } from "./Shell";
import type { SettingsPath } from "./SharedSettings";
import type { LinkState } from "./socket";
import type { MessageTarget, State } from "./store";
import type { Setup } from "./setup";
import { InboxCount } from "./InboxCount";
import { NoBots, Welcome } from "./Welcome";
import { cx } from "./ui/cx";
import { IconButton } from "./ui/button";
import { Icon, type IconData } from "./ui/icon";
import { Lockup } from "./ui/mark";
import { Menu, MenuItem } from "./ui/menu";
import { useLinger } from "./ui/motion";
import { BarButton, Page } from "./ui/page";

interface BotsProps {
  state: State;
  loaded: boolean;
  link: LinkState;
  setup: Setup;
  /** The account has no harness yet: every page but its Welcome page is shut. */
  locked: boolean;
  onOpen: (bot: string, target?: MessageTarget) => void;
  onOrder: (bots: string[]) => void;
  onNew: () => void;
}

export interface SidebarProps extends BotsProps {
  selected: string | null;
  collapsed: boolean;
  page: SettingsPath | "/inbox" | "/library" | null;
  onHome: () => void;
  onPage: (path: SettingsPath | "/inbox") => void;
  onCollapse: () => void;
  onSignOut: () => void;
  news: AnnouncementView | null;
  onPutNewsAway: () => void;
  onReadNews: () => void;
}

/** The bots as a phone's first page. */
export function Bots({ hidden, ...bots }: BotsProps & { hidden: boolean }) {
  const { state, link, setup, locked, onNew } = bots;
  return (
    <div hidden={hidden} className="h-full min-h-0">
      <Page title="Bucky" mark={<Lockup size={34} />} actions={<BarButton icon={PlusIcon} label="New bot" onClick={onNew} disabled={locked} />}>
        <div className="-mx-2.5">
          {locked && (state.seq !== null || state.bots.length > 0) ? (
            <Welcome offline={link !== "open"} setup={setup} onMake={onNew} />
          ) : state.seq !== null && state.bots.length === 0 ? (
            <NoBots onMake={onNew} />
          ) : (
            <BotNav {...bots} selected={null} />
          )}
        </div>
      </Page>
    </div>
  );
}

function BotNav({ state, loaded, link, selected, locked, onOpen, onOrder }: BotsProps & { selected: string | null }) {
  return (
    <>
      {link === "offline" && <SideNote>Offline. Showing what was loaded.</SideNote>}
      <InstallHint />
      <nav aria-label="Bots" className="bot-list mt-4 grid grid-cols-1 gap-0.5 first:mt-1.5 max-md:gap-0">
        {!loaded || (state.seq === null && state.bots.length === 0) ? (
          <p role="status" className="shimmer m-0 w-fit px-2.5 py-2 text-14 text-ink-3">Loading bots</p>
        ) : locked && state.bots.length === 0 ? (
          <p className="mx-2.5 my-2 text-14 text-ink-3">Create your first bot</p>
        ) : (
          <BotList state={state} selected={selected} disabled={locked} offline={link !== "open"} onOpen={onOpen} onOrder={onOrder} />
        )}
      </nav>
    </>
  );
}

const FOOTER_BUTTON = "bg-transparent text-ink-2 enabled:hover:bg-hover enabled:hover:text-ink aria-[current=page]:bg-white! aria-[current=page]:text-ink aria-[current=page]:shadow-chosen";

export function Sidebar(props: SidebarProps) {
  const { state, selected, collapsed, page, locked, onHome, onPage, onNew, onCollapse, onSignOut, news, onPutNewsAway, onReadNews } = props;
  const shown = useLinger(!collapsed, PANEL_CLOSE_MS);
  const toggle = (
    <IconButton
      icon={SidebarLeftIcon}
      label={collapsed ? "Show sidebar" : "Hide sidebar"}
      iconSize={15}
      onClick={onCollapse}
      className={cx(SIDE_ICON, collapsed && "fixed left-[calc(max(--spacing(4),var(--lights))+env(safe-area-inset-left,0px))] z-20 -translate-y-1/2 animate-fade-in", collapsed && (selected ? "top-5" : "top-[max(--spacing(5),calc(--spacing(6.5)-var(--title-bar)))]"))}
    />
  );

  return (
    <>
      {collapsed && toggle}
      {shown && (
        <aside data-glide="from-left" data-leaving={collapsed || undefined} inert={collapsed} className="sidebar flex min-h-0 min-w-0 flex-col font-sans text-15 text-ink antialiased">
          <header className="flex h-[calc(--spacing(10)+var(--inset-top))] shrink-0 items-center justify-between pr-2.5 pl-[max(--spacing(4),var(--lights))] pt-[var(--inset-top)]">
            <button type="button" aria-label="Bucky home" onClick={onHome} className="rounded-md border-0 bg-transparent p-0.5 outline-none focus-visible:shadow-focus">
              <Lockup />
            </button>
            <div className="flex items-center gap-0.5">
              <IconButton icon={PlusIcon} label="New bot" iconSize={15} onClick={onNew} disabled={locked} className={SIDE_ICON} />
              {!collapsed && toggle}
            </div>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-[calc(--spacing(4)+env(safe-area-inset-bottom))]">
            <BotNav {...props} />
          </div>
          <AnnouncementCard news={news} onPutAway={onPutNewsAway} onMore={onReadNews} />
          <footer className="grid shrink-0 grid-cols-[1fr_auto_auto] items-center gap-0.5 px-2 pt-2 pb-[calc(--spacing(2)+env(safe-area-inset-bottom))]">
            <button
              type="button"
              aria-current={page === "/inbox" ? "page" : undefined}
              disabled={locked}
              onClick={() => onPage("/inbox")}
              className={cx(FOOTER_BUTTON, ROW, "col-span-full text-13")}
            >
              <FooterIcon icon={InboxIcon} />
              Inbox
              <span className="ml-auto"><InboxCount count={state.inboxUnread} needs={state.needs.length} /></span>
            </button>
            <button
              type="button"
              aria-current={page === "/settings" ? "page" : undefined}
              disabled={locked}
              onClick={() => onPage("/settings")}
              className={cx(FOOTER_BUTTON, "mr-auto flex h-8 items-center gap-2.5 rounded-md border-0 px-2 text-13 whitespace-nowrap md:pointer-coarse:h-10 outline-none focus-visible:shadow-focus")}
            >
              <FooterIcon icon={SlidersHorizontalIcon} />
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
              trigger={<IconButton icon={Settings01Icon} label="Settings" iconSize={17} className="size-7 text-ink-2 data-popup-open:bg-chosen" />}
            >
              <MenuItem icon={Logout01Icon} onSelect={onSignOut}>Sign out</MenuItem>
            </Menu>
          </footer>
        </aside>
      )}
    </>
  );
}

const SIDE_ICON = "not-hover:text-ink-3/80";
const ROW = "m-0 flex h-8 w-full items-center gap-2.5 rounded-md border-0 px-2 text-left md:pointer-coarse:h-10 text-ink outline-none focus-visible:shadow-focus";

/** In the column of the bots' faces, so the labels line up with their names. */
function FooterIcon({ icon }: { icon: IconData }) {
  return <span className="grid w-7 shrink-0 place-items-center md:pointer-coarse:w-8"><Icon icon={icon} size={17} /></span>;
}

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
