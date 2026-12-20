import { Menu as BaseMenu } from "@base-ui/react/menu";
import { ArrowRight01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import type { ReactElement, ReactNode } from "react";
import { cx } from "./cx";
import { Icon, type IconData } from "./icon";

const ITEM = "flex h-8.5 cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-13 outline-none select-none data-disabled:cursor-default data-disabled:opacity-45";
const DEFAULT_ITEM = "text-ink data-highlighted:bg-subtle";

interface PopupProps {
  readonly children: ReactNode;
  readonly side?: "top" | "bottom" | "left" | "right";
  readonly align?: "start" | "center" | "end";
  readonly width?: number;
  readonly className?: string;
}

function MenuPopup({ children, side, align = "start", width = 200, className }: PopupProps) {
  return (
    <BaseMenu.Portal>
      <BaseMenu.Positioner sideOffset={6} side={side} align={align} className="z-50 outline-none">
        <BaseMenu.Popup
          style={{ width }}
          className={cx(
            "max-h-[var(--available-height)] origin-[var(--transform-origin)] overflow-y-auto rounded-lg bg-white p-1 font-sans shadow-pop outline-none transition-[opacity,scale] duration-100 data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-starting-style:scale-[0.98] data-starting-style:opacity-0",
            className,
          )}
        >
          {children}
        </BaseMenu.Popup>
      </BaseMenu.Positioner>
    </BaseMenu.Portal>
  );
}

export function Menu({ trigger, side = "bottom", ...popup }: PopupProps & { readonly trigger: ReactElement }) {
  return (
    <BaseMenu.Root>
      <BaseMenu.Trigger render={trigger} />
      <MenuPopup side={side} {...popup} />
    </BaseMenu.Root>
  );
}

export function Submenu({ icon, label, children, width }: {
  readonly icon: IconData;
  readonly label: string;
  readonly children: ReactNode;
  readonly width?: number;
}) {
  return (
    <BaseMenu.SubmenuRoot>
      <BaseMenu.SubmenuTrigger className={cx(ITEM, DEFAULT_ITEM, "data-popup-open:bg-subtle")}>
        <Icon icon={icon} size={16} className="text-ink-2" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <Icon icon={ArrowRight01Icon} size={14} className="text-ink-3" />
      </BaseMenu.SubmenuTrigger>
      <MenuPopup width={width}>{children}</MenuPopup>
    </BaseMenu.SubmenuRoot>
  );
}

/** `lead` takes the icon's place for a mark that is not a Hugeicon; `checked` marks the item the menu now has. */
export function MenuItem({
  icon,
  lead,
  checked = false,
  children,
  onSelect,
  disabled = false,
  tone = "default",
}: {
  readonly icon?: IconData;
  readonly lead?: ReactNode;
  readonly checked?: boolean;
  readonly children: ReactNode;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  readonly tone?: "default" | "danger";
}) {
  return (
    <BaseMenu.Item
      onClick={onSelect}
      disabled={disabled}
      className={cx(ITEM, tone === "danger" ? "text-bad data-highlighted:bg-bad-soft data-highlighted:text-bad-ink" : DEFAULT_ITEM)}
    >
      {icon ? <Icon icon={icon} size={16} className={tone === "danger" ? undefined : "text-ink-2"} /> : lead}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {checked ? <Icon icon={Tick02Icon} size={14} className="text-ink" /> : null}
    </BaseMenu.Item>
  );
}

export function MenuSeparator() {
  return <BaseMenu.Separator className="mx-0 my-1 h-px border-0 bg-line" />;
}
