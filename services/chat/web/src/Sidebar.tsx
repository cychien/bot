import { BookOpen01Icon, Logout01Icon, Notification01Icon, PlusSignIcon, Settings01Icon, SidebarLeftIcon, UserGroupIcon } from "@hugeicons/core-free-icons";
import { forwardRef, type ButtonHTMLAttributes, type ReactNode, useEffect, useState } from "react";
import type { BotView, MessageView } from "../../src/clientwire";
import { cardLine } from "../../src/catalog";
import { ago } from "./ago";
import type { LinkState } from "./socket";
import { type State, liveTurn, markOf, openTabs, runningCount } from "./store";
import type { Setup } from "./setup";
import { Welcome } from "./Welcome";
import { cx } from "./ui/cx";
import { BotFace } from "./ui/avatar";
import { Icon, type IconData } from "./ui/icon";
import { BuckyMark } from "./ui/mark";
import { Menu, MenuItem, MenuSeparator } from "./ui/menu";

export interface SidebarProps {
  state: State;
  loaded: boolean;
  link: LinkState;
  narrow: boolean;
  library: boolean;
  selected: string | null;
  sharing: boolean;
  setup: Setup;
  /** The account has no harness yet: every page but its Welcome page is shut. */
  locked: boolean;
  onHome: () => void;
  onOpen: (bot: string) => void;
  onShared: () => void;
  onLibrary: () => void;
  onNew: () => void;
  onCollapse: () => void;
  onSignOut: () => void;
}

/** The bots, and the way to everything else: Shared settings, a new bot, and the account's settings menu. */
export function Sidebar({ state, loaded, link, narrow, library, selected, sharing, setup, locked, onHome, onOpen, onShared, onLibrary, onNew, onCollapse, onSignOut }: SidebarProps) {
  const notifications = useNotifications();
  const settings = (
    <Menu side={narrow ? "bottom" : "top"} align={narrow ? "end" : "start"} trigger={<SideIconButton icon={Settings01Icon} label="Settings" />}>
      {library && !locked && (
        <MenuItem icon={BookOpen01Icon} onSelect={onLibrary}>
          Skills & instructions
        </MenuItem>
      )}
      {notifications.offer && (
        <MenuItem icon={Notification01Icon} onSelect={notifications.turnOn}>
          Turn on notifications
        </MenuItem>
      )}
      {((library && !locked) || notifications.offer) && <MenuSeparator />}
      <MenuItem icon={Logout01Icon} onSelect={onSignOut}>
        Sign out
      </MenuItem>
    </Menu>
  );

  return (
    <aside className="sidebar flex min-h-0 flex-col overflow-hidden border-0 border-r border-solid border-line bg-canvas px-2 pt-2 pb-2 font-sans text-15 text-ink antialiased [color-scheme:light] max-md:border-r-0 max-md:p-0">
      {narrow ? (
        <header className="flex items-center gap-2 pt-[calc(--spacing(3)+env(safe-area-inset-top))] pr-3.5 pb-3 pl-3">
          <Brand size={26} className="text-18" onClick={onHome} />
          <span className="flex-1" />
          <SideIconButton icon={UserGroupIcon} label="Shared settings" onClick={onShared} disabled={locked} />
          {settings}
        </header>
      ) : (
        <>
          <header className="flex items-center gap-2 pb-4">
            <Brand size={22} className="text-16" onClick={onHome} />
            <span className="flex-1" />
            <SideIconButton icon={SidebarLeftIcon} label="Hide sidebar" iconSize={16} onClick={onCollapse} />
          </header>
          <nav className="grid gap-0.5">
            <button
              type="button"
              aria-current={sharing ? "page" : undefined}
              onClick={onShared}
              disabled={locked}
              className={cx(
                "m-0 flex cursor-pointer items-center gap-2.5 rounded-field border-0 px-2 py-2 text-left font-sans text-14 outline-none focus-visible:shadow-focus disabled:cursor-default disabled:bg-transparent disabled:opacity-100 disabled:text-ink-2",
                sharing ? "bg-white text-ink shadow-[0_0_0_1px_var(--color-line)]" : "bg-transparent text-ink-2 hover:bg-ink/[0.04] hover:text-ink",
              )}
            >
              <Icon icon={UserGroupIcon} />
              Shared settings
            </button>
          </nav>
        </>
      )}
      {link === "offline" && <SideNote>Offline. Showing what was loaded.</SideNote>}
      {notifications.problem && <SideNote>{notifications.problem}</SideNote>}
      <InstallHint />
      <div className={cx("flex items-center justify-between px-2 pb-1.5 text-12 font-medium text-ink-3", narrow ? "mx-2.5 pt-2" : "pt-5")}>
        Bots
        <button
          type="button"
          aria-label="New bot"
          title={locked ? "Connect a harness first" : "New bot"}
          onClick={onNew}
          disabled={locked}
          className="m-0 -mr-1 grid size-6 cursor-pointer place-items-center rounded-sm border-0 bg-transparent p-0 text-ink-3 outline-none hover:bg-ink/[0.05] hover:text-ink focus-visible:shadow-focus disabled:cursor-default disabled:bg-transparent disabled:opacity-100 disabled:text-ink-3"
        >
          <Icon icon={PlusSignIcon} size={16} strokeWidth={1.8} />
        </button>
      </div>
      <nav aria-label="Bots" className={cx("min-h-0 flex-1 overflow-y-auto", narrow && "px-2.5")}>
        {!loaded || (state.seq === null && state.bots.length === 0) ? (
          <p className="m-0 px-2 py-2 text-13 text-ink-3">Loading…</p>
        ) : state.bots.length === 0 || (narrow && locked) ? (
          narrow ? (
            <Welcome offline={link !== "open"} setup={setup} onMake={onNew} />
          ) : (
            <p className="m-2 rounded-card border border-dashed border-line-2 p-3.5 text-center text-13 text-ink-3">Create your first bot</p>
          )
        ) : (
          <ul className="m-0 grid list-none gap-0.5 p-0">
            {state.bots.map((bot) => (
              <li key={bot.id} className="min-w-0">
                <BotRow state={state} bot={bot} selected={bot.id === selected} disabled={locked} onOpen={() => onOpen(bot.id)} />
              </li>
            ))}
          </ul>
        )}
      </nav>
      {!narrow && <footer className="flex items-center gap-1.5 border-0 border-t border-solid border-line px-1 pt-2.5 pb-0.5">{settings}</footer>}
    </aside>
  );
}

type Status = "working" | "question" | "asleep" | null;

function BotRow({ state, bot, selected, disabled, onOpen }: { state: State; bot: BotView; selected: boolean; disabled: boolean; onOpen: () => void }) {
  const now = useNow();
  const tabs = openTabs(state, bot.id);
  const last = latest(state, bot.id);
  const working = runningCount(state, bot.id) || tabs.some((t) => liveTurn(state, t.id) !== null);
  const status: Status = tabs.some((t) => markOf(state, t) === "question")
    ? "question"
    : bot.state === "making" || working
      ? "working"
      : bot.state === "ready" && !bot.online
        ? "asleep"
        : null;
  const at = Math.max(last?.at ?? 0, ...tabs.map((t) => t.lastActivityAt));
  return (
    <button
      type="button"
      aria-current={selected ? "page" : undefined}
      onClick={onOpen}
      disabled={disabled}
      className={cx(
        "m-0 flex w-full cursor-pointer items-center gap-2.5 rounded-field border-0 p-2 text-left font-sans outline-none focus-visible:shadow-focus disabled:cursor-default disabled:bg-transparent disabled:opacity-100",
        selected ? "bg-white shadow-[0_0_0_1px_var(--color-line),0_1px_2px_rgb(28_25_23/0.04)]" : "bg-transparent hover:bg-ink/[0.04]",
      )}
    >
      <span aria-hidden="true" className="relative grid size-8 shrink-0 place-items-center rounded-md border border-solid border-line bg-subtle text-13 font-semibold text-ink-2">
        <BotFace name={bot.name} image={bot.avatar} />
        {status && (
          <span className="absolute -right-1 -bottom-1 grid rounded-full bg-canvas p-0.5">
            <StatusBadge status={status} />
          </span>
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-14 leading-[1.3] font-medium text-ink">{bot.name}</span>
        <span className="block truncate text-13 leading-[1.4] text-ink-3">{lastLine(bot, working, last)}</span>
      </span>
      {at > 0 && <span className="mt-0.5 self-start text-12 text-ink-3">{ago(at, now)}</span>}
    </button>
  );
}

function StatusBadge({ status }: { status: Exclude<Status, null> }) {
  if (status === "working") {
    return (
      <svg width="12" height="12" viewBox="0 0 14 14" className="animate-[spin_1.1s_linear_infinite] motion-reduce:animate-none">
        <circle cx="7" cy="7" r="5" fill="none" stroke="var(--color-hat)" strokeWidth="2.2" strokeDasharray="20 12" strokeLinecap="round" />
      </svg>
    );
  }
  if (status === "question") {
    return (
      <svg width="12" height="12" viewBox="0 0 14 14">
        <circle cx="7" cy="7" r="4.5" fill="var(--color-attn)" />
      </svg>
    );
  }
  return (
    <svg width="12" height="12" viewBox="0 0 14 14">
      <circle cx="7" cy="7" r="4" fill="none" stroke="var(--color-ink-3)" strokeWidth="1.6" />
    </svg>
  );
}

const SideIconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconData; label: string; iconSize?: number }>(function SideIconButton({ icon, label, iconSize = 18, className, ...props }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      title={label}
      className={cx(
        "m-0 grid size-7.5 shrink-0 cursor-pointer place-items-center rounded-md border-0 bg-transparent p-0 text-ink-3 outline-none hover:bg-ink/[0.05] hover:text-ink focus-visible:shadow-focus disabled:cursor-default disabled:bg-transparent disabled:opacity-100 disabled:text-ink-3 data-[popup-open]:bg-ink/[0.05] data-[popup-open]:text-ink",
        className,
      )}
      {...props}
    >
      <Icon icon={icon} size={iconSize} />
    </button>
  );
});

/** The mark and name, which lead back to the home page. */
function Brand({ size, className, onClick }: { size: number; className: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cx("m-0 flex cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2 py-1 font-sans leading-none font-semibold tracking-[-0.03em] text-ink outline-none focus-visible:shadow-focus", className)}
    >
      <BuckyMark size={size} />
      Bucky
    </button>
  );
}

/** The button that brings a hidden sidebar back, where its own hide button sat. */
export function ShowSidebar({ onClick }: { onClick: () => void }) {
  return <SideIconButton icon={SidebarLeftIcon} label="Show sidebar" iconSize={16} onClick={onClick} className="fixed top-2 left-3 z-20" />;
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

/** Offers to turn notifications on: browsers, and iOS above all, ask only from a tap. Once allowed, the subscription
 * is sent again at each start, so a renewed one reaches the Desk. */
function useNotifications(): { offer: boolean; turnOn: () => void; problem: string | null } {
  const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const [permission, setPermission] = useState(() => (supported ? Notification.permission : "denied"));
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (permission === "granted") subscribe().catch(() => {});
  }, [permission]);

  async function turnOn() {
    try {
      const answer = await Notification.requestPermission();
      setPermission(answer);
      setProblem(answer === "granted" ? null : "Notifications are off for this app.");
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    }
  }

  return { offer: supported && !(ios() && !standalone()) && permission === "default", turnOn: () => void turnOn(), problem };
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

function ios(): boolean {
  return /iPhone|iPad/.test(navigator.userAgent);
}

function standalone(): boolean {
  return window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
}

/** On an iPhone the app must be on the Home Screen before it can notify. */
function InstallHint() {
  const [hidden, setHidden] = useState(() => localStorage.getItem("install-hint") === "hidden");
  if (hidden || !ios() || standalone()) return null;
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
