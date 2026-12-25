import { BubbleChatIcon, InboxIcon, Settings01Icon } from "@hugeicons/core-free-icons";
import { InboxCount } from "./InboxCount";
import { cx } from "./ui/cx";
import { Icon } from "./ui/icon";

const TABS = [
  { path: "/", label: "Bots", icon: BubbleChatIcon },
  { path: "/inbox", label: "Inbox", icon: InboxIcon },
  { path: "/settings", label: "Settings", icon: Settings01Icon },
] as const;

export type TabPath = (typeof TABS)[number]["path"];

/** The app's main pages, at the foot of a phone. Tapping the one shown returns to its top. */
export function TabBar({ current, needs, unread, onGo }: { current: TabPath; needs: number; unread: number; onGo: (path: TabPath) => void }) {
  return (
    <nav aria-label="Main" className="tab-bar glass absolute inset-x-0 bottom-(--foot) z-30 mx-auto grid w-[min(calc(100%-32px),320px)] grid-cols-3 rounded-full p-1 font-sans text-ink select-none">
      {TABS.map(({ path, label, icon }) => {
        const selected = path === current;
        return (
          <button
            key={path}
            type="button"
            aria-current={selected ? "page" : undefined}
            onClick={() => (selected ? document.querySelector(".home [data-page]:not([hidden] *)")?.scrollTo({ top: 0, behavior: "smooth" }) : onGo(path))}
            className={cx("relative m-0 grid h-13.5 cursor-pointer place-items-center content-center gap-0.5 rounded-full border-0 p-0 outline-none focus-visible:shadow-focus", selected ? "bg-ink/[0.07]" : "bg-transparent")}
          >
            <Icon icon={icon} size={25} strokeWidth={selected ? 2 : 1.6} />
            <span className={cx("text-[11px] leading-3.5", selected ? "font-semibold" : "font-medium")}>{label}</span>
            {path === "/inbox" && <span className="absolute top-1 left-1/2 ml-1.5"><InboxCount needs={needs} unread={unread} /></span>}
          </button>
        );
      })}
    </nav>
  );
}
