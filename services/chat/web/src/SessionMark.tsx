import { Message01Icon } from "@hugeicons/core-free-icons";
import type { TabView } from "../../src/clientwire";
import type { Mark } from "./store";
import { cx } from "./ui/cx";
import { Icon } from "./ui/icon";

export interface Session {
  tab: TabView;
  mark: Mark;
}

export function tabName(tab: TabView): string {
  return tab.title || (tab.view === "terminal" ? "Terminal" : "New session");
}

const STATUS = {
  running: { label: "Working", color: "bg-hat" },
  queued: { label: "Waiting to run", color: "bg-hat" },
  needs: { label: "Needs you", color: "bg-attn" },
  unread: { label: "New reply", color: "bg-ok" },
};

export function SessionIcon({ mark, size = 16 }: Pick<Session, "mark"> & { size?: number }) {
  const status = mark && STATUS[mark];
  return (
    <span className="relative grid shrink-0 place-items-center">
      <Icon icon={Message01Icon} size={size} className="text-ink-3" />
      {status && (
        <span
          role="img"
          aria-label={status.label}
          title={status.label}
          className={cx("absolute -right-0.5 -bottom-px size-1.75 rounded-full shadow-[0_0_0_1.5px_var(--under,white)]", status.color)}
        />
      )}
    </span>
  );
}
