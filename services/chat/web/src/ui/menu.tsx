import { Menu as BaseMenu } from "@base-ui/react/menu";
import { Tick02Icon } from "@hugeicons/core-free-icons";
import type { ReactElement, ReactNode } from "react";
import { cx } from "./cx";
import { Icon, type IconData } from "./icon";

/** A menu that opens from `trigger`, a button element it renders as. */
export function Menu({
  trigger,
  children,
  side = "bottom",
  align = "start",
  width = 200,
}: {
  readonly trigger: ReactElement;
  readonly children: ReactNode;
  readonly side?: "top" | "bottom" | "left" | "right";
  readonly align?: "start" | "center" | "end";
  readonly width?: number;
}) {
  return (
    <BaseMenu.Root>
      <BaseMenu.Trigger render={trigger} />
      <BaseMenu.Portal>
        <BaseMenu.Positioner sideOffset={6} side={side} align={align} className="z-50 outline-none">
          <BaseMenu.Popup
            style={{ width }}
            className="origin-[var(--transform-origin)] rounded-lg bg-white p-1 font-sans shadow-pop outline-none transition-[opacity,scale] duration-100 data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-starting-style:scale-[0.98] data-starting-style:opacity-0"
          >
            {children}
          </BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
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
      className={cx(
        "flex h-8.5 cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-13 outline-none select-none data-highlighted:bg-subtle data-disabled:cursor-default data-disabled:opacity-45",
        tone === "danger" ? "text-bad" : "text-ink",
      )}
    >
      {icon ? <Icon icon={icon} size={16} className={tone === "danger" ? "text-bad" : "text-ink-2"} /> : lead}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {checked ? <Icon icon={Tick02Icon} size={14} className="text-ink" /> : null}
    </BaseMenu.Item>
  );
}

export function MenuSeparator() {
  return <BaseMenu.Separator className="mx-0 my-1 h-px border-0 bg-line" />;
}
