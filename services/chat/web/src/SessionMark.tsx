import { Clock01Icon, FlashIcon, Message01Icon } from "@hugeicons/core-free-icons";
import type { TabView } from "../../src/clientwire";
import type { Mark } from "./store";
import { cx } from "./ui/cx";
import { Icon } from "./ui/icon";

export interface Session {
  tab: TabView;
  mark: Mark;
  open: boolean;
}

export function tabName(tab: TabView): string {
  return tab.main ? "Main" : tab.title || "New session";
}

const STATUS = {
  running: { label: "Working", color: "bg-hat" },
  queued: { label: "Waiting to run", color: "bg-hat" },
  question: { label: "Asks you something", color: "bg-bad" },
  unread: { label: "New reply", color: "bg-ok" },
};

export function SessionIcon({ tab, mark, size = 16 }: Pick<Session, "tab" | "mark"> & { size?: number }) {
  const status = mark && STATUS[mark];
  const rule = tab.openedBy === "rule";
  const icon = !tab.automation ? Message01Icon : rule ? FlashIcon : Clock01Icon;
  const label = tab.automation ? (rule ? "Opened by a rule" : "Opened by a routine") : undefined;
  return (
    <span className="relative grid shrink-0 place-items-center">
      <Icon icon={icon} size={size} label={label} className="text-ink-3" />
      {status && (
        <span
          role="img"
          aria-label={status.label}
          title={status.label}
          className={cx("absolute -right-0.5 -bottom-px size-1.75 rounded-full shadow-[0_0_0_1.5px_white]", status.color)}
        />
      )}
    </span>
  );
}
