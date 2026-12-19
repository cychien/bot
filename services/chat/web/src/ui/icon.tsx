import { CheckIcon, CheckmarkCircle02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import { cx } from "./cx";

export type IconData = IconSvgElement;

/** Icons that read too thin at the shared stroke. */
const OWN_STROKE = new Map<IconData, number>([
  [CheckIcon, 2],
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
