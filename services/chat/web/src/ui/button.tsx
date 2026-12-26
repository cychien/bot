import { Loading03Icon, PlusIcon } from "@hugeicons/core-free-icons";
import { type AnchorHTMLAttributes, type ButtonHTMLAttributes, forwardRef, type ReactNode } from "react";
import { cx } from "./cx";
import { Icon, type IconData } from "./icon";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "danger-ghost";
export type ButtonSize = "sm" | "md" | "lg";

const BASE =
  "m-0 inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 border-0 py-0 font-sans font-medium whitespace-nowrap no-underline transition-[background-color,box-shadow,color,opacity,scale] duration-[150ms,150ms,150ms,150ms,120ms] hover:duration-[0s,0s,0s,150ms,120ms] select-none active:scale-[0.98] disabled:pointer-events-none disabled:opacity-45 aria-disabled:pointer-events-none aria-disabled:opacity-45 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink/40";

const VARIANTS: Record<ButtonVariant, string> = {
  primary: "bg-ink text-white shadow-ink hover:bg-ink/88 not-aria-busy:disabled:bg-chosen not-aria-busy:disabled:text-ink-3 not-aria-busy:disabled:opacity-100 not-aria-busy:disabled:shadow-none",
  secondary: "bg-white text-ink shadow-button hover:bg-canvas",
  ghost: "bg-transparent text-ink-2 hover:bg-hover hover:text-ink",
  danger: "bg-bad text-white hover:bg-bad-hover",
  "danger-ghost": "bg-transparent text-bad hover:bg-bad-soft hover:text-bad-ink",
};

const SIZES: Record<ButtonSize, string> = {
  sm: "h-7.5 rounded-sm px-3 text-13 pointer-coarse:h-9 pointer-coarse:rounded-(--button-radius) pointer-coarse:px-3.5",
  md: "h-9 rounded-md px-3.5 text-14 pointer-coarse:h-11 pointer-coarse:rounded-(--button-radius) pointer-coarse:px-4.5",
  lg: "h-10.5 rounded-lg px-4 text-14 pointer-coarse:h-12.5 pointer-coarse:rounded-(--button-radius) pointer-coarse:px-5",
};

export function buttonClass({ variant = "secondary", size = "md", className }: { readonly variant?: ButtonVariant | undefined; readonly size?: ButtonSize | undefined; readonly className?: string | undefined } = {}): string {
  return cx(BASE, VARIANTS[variant], SIZES[size], className);
}

interface OwnProps {
  readonly variant?: ButtonVariant | undefined;
  readonly size?: ButtonSize | undefined;
  readonly icon?: IconData | undefined;
  /** A leading mark that is not a Hugeicon, such as a brand logo. */
  readonly lead?: ReactNode;
  readonly children?: ReactNode;
}

/** `loading` keeps the label, swaps the leading icon for a spinner, and disables the button meanwhile. */
export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & OwnProps & { readonly loading?: boolean | undefined }>(function Button(
  { variant, size, icon, lead, loading = false, disabled, className, type = "button", children, ...props },
  ref,
) {
  return (
    <button ref={ref} type={type} disabled={disabled || loading} aria-busy={loading || undefined} className={buttonClass({ variant, size, className })} {...props}>
      {loading ? <Icon icon={Loading03Icon} size={size === "sm" ? 16 : 18} className="animate-spin" /> : icon ? <Icon icon={icon} size={size === "sm" ? 16 : 18} /> : lead}
      {children}
    </button>
  );
});

export const ButtonAnchor = forwardRef<HTMLAnchorElement, AnchorHTMLAttributes<HTMLAnchorElement> & OwnProps>(function ButtonAnchor({ variant, size, icon, lead, className, children, ...props }, ref) {
  return (
    <a ref={ref} className={buttonClass({ variant, size, className })} {...props}>
      {icon ? <Icon icon={icon} size={size === "sm" ? 16 : 18} /> : lead}
      {children}
    </a>
  );
});

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly icon: IconData;
  readonly label: string;
  readonly size?: "sm" | "md";
  readonly iconSize?: number;
  readonly strokeWidth?: number;
}

/** A square button holding one icon; `label` is its accessible name and tooltip. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
  function IconButton({ icon, label, size = "md", iconSize = size === "sm" ? 15 : 18, strokeWidth, className, type = "button", ...props }, ref) {
    return (
      <button
        ref={ref}
        type={type}
        aria-label={label}
        title={label}
        className={cx(
          "m-0 grid shrink-0 cursor-pointer place-items-center rounded-sm border-0 bg-transparent p-0 text-ink-3 outline-none transition-colors hover:duration-0 focus-visible:shadow-focus hover:bg-hover hover:text-ink aria-pressed:bg-chosen aria-pressed:text-ink disabled:pointer-events-none disabled:opacity-40",
          "reach pointer-coarse:size-9 pointer-coarse:rounded-full",
          iconSize <= 16 ? "size-6 pointer-coarse:[&>svg]:size-5" : "size-6.5 pointer-coarse:[&>svg]:size-6",
          className,
        )}
        {...props}
      >
        <Icon icon={icon} size={iconSize} strokeWidth={strokeWidth} />
      </button>
    );
  },
);

export function AddButton({ className, ...props }: Omit<IconButtonProps, "icon" | "iconSize">) {
  return <IconButton icon={PlusIcon} iconSize={props.size === "sm" ? 14 : 15} className={cx("not-hover:text-ink-3/60", className)} {...props} />;
}
