import { CheckCheckIcon, CheckIcon, CheckmarkCircle02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import { cx } from "./cx";

export type IconData = IconSvgElement;

const LINE = { stroke: "currentColor", strokeLinecap: "round", strokeLinejoin: "round", strokeWidth: "1.5" };

/** Hugeicons' own keyboard looks like a bot. */
export const KeyboardIcon: IconData = [
  ["rect", { ...LINE, x: "2", y: "5", width: "20", height: "14", rx: "3.5", key: "case" }],
  ["path", { ...LINE, d: "M6 9H6.5M10 9H10.5M13.75 9H14.25M17.5 9H18", key: "top" }],
  ["path", { ...LINE, d: "M6 12.25H6.5M10 12.25H10.5M13.75 12.25H14.25M17.5 12.25H18", key: "middle" }],
  ["path", { ...LINE, d: "M8.5 15.5H15.5", key: "space" }],
];

/** Icons that read too thin at the shared stroke. */
const OWN_STROKE = new Map<IconData, number>([
  [CheckIcon, 2],
  [CheckCheckIcon, 2],
  [CheckmarkCircle02Icon, 1.8],
]);

/** Every icon in the app: Hugeicons at the design's 1.5 stroke (or the icon's own), sized in px, colored by currentColor. */
export function Icon({ icon, size = 18, strokeWidth = OWN_STROKE.get(icon) ?? 1.5, className, label }: { readonly icon: IconData; readonly size?: number; readonly strokeWidth?: number; readonly className?: string | undefined; readonly label?: string | undefined }) {
  return (
    <HugeiconsIcon
      icon={icon}
      size={size}
      strokeWidth={strokeWidth}
      color="currentColor"
      className={cx("shrink-0", className)}
      aria-hidden={label ? undefined : true}
      aria-label={label}
      role={label ? "img" : undefined}
    />
  );
}
