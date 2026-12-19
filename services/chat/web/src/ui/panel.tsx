import { ArrowRight01Icon } from "@hugeicons/core-free-icons";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cx } from "./cx";
import { Icon, type IconData } from "./icon";

export const CHIP = "inline-flex h-5 items-center gap-1.5 rounded-full bg-subtle px-2.5 py-0 text-12 leading-none text-ink-2";

/** A titled part of a side panel: a quiet heading, an optional action beside it, then its content. */
export function Group({ title, count, action, children, compact = false, className }: { readonly title: ReactNode; readonly count?: number | undefined; readonly action?: ReactNode; readonly children: ReactNode; readonly compact?: boolean; readonly className?: string }) {
  return (
    <section className={cx("first:mt-0", compact ? "mt-4" : "mt-5.5", className)}>
      <div className={cx("flex min-h-5 items-center gap-1.5 text-12 font-medium text-ink-3", compact ? "mb-1" : "mb-2")}>
        <h3 className="m-0 text-12 font-medium">{title}</h3>
        {count !== undefined ? <span className="font-normal">{count}</span> : null}
        <span className="flex-1" />
        {action}
      </div>
      {children}
    </section>
  );
}

/** The quiet text button beside a group's heading. */
export function GroupAction({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { readonly children: ReactNode }) {
  return (
    <button
      type="button"
      className="m-0 cursor-pointer rounded-sm border-0 bg-transparent px-1 py-0 font-sans text-12 font-medium text-ink-2 outline-none hover:text-ink focus-visible:shadow-focus disabled:cursor-default disabled:opacity-45"
      {...props}
    >
      {children}
    </button>
  );
}

/** Rows in one bordered card, each divided from the one before. */
export function List({ children }: { readonly children: ReactNode }) {
  return <div className="overflow-hidden rounded-[14px] border border-solid border-line bg-white [&>*+*]:border-0 [&>*+*]:border-t [&>*+*]:border-solid [&>*+*]:border-line">{children}</div>;
}

/** A tile for a row's leading icon or brand mark. */
export function RowIcon({ icon, children, size = "md" }: { readonly icon?: IconData; readonly children?: ReactNode; readonly size?: "md" | "lg" }) {
  return (
    <span className={cx("grid shrink-0 place-items-center rounded-md bg-canvas text-ink-2 shadow-tile", size === "lg" ? "size-8" : "size-7")}>
      {icon ? <Icon icon={icon} size={size === "lg" ? 18 : 15} /> : children}
    </span>
  );
}

/** One line of a list: a leading tile, a title over a detail, and what trails it. With `onClick` the row is a button
 * that ends in a chevron unless something else trails it. */
export function Row({
  lead,
  title,
  detail,
  trail,
  onClick,
  disabled,
  warn = false,
  compact = false,
}: {
  readonly lead?: ReactNode;
  readonly title: ReactNode;
  readonly detail?: ReactNode;
  readonly trail?: ReactNode;
  readonly onClick?: () => void;
  readonly disabled?: boolean;
  readonly warn?: boolean;
  /** A dependent line, such as a repository under its installation. */
  readonly compact?: boolean;
}) {
  const body = (
    <>
      {lead}
      <span className="min-w-0 flex-1 leading-[1.4]">
        <span className={cx("block truncate", compact ? "text-13 text-ink" : "text-14 font-medium text-ink")}>{title}</span>
        {detail ? <span className={cx("block truncate text-12", warn ? "text-bad" : "text-ink-3")}>{detail}</span> : null}
      </span>
      {trail ?? (onClick ? <Icon icon={ArrowRight01Icon} size={16} className="text-ink-3" /> : null)}
    </>
  );
  const layout = cx("flex w-full items-center gap-3 text-left font-sans", compact ? "min-h-10 px-3.5 py-2" : "min-h-11.5 px-3.5 py-2.75");
  if (!onClick) return <div className={layout}>{body}</div>;
  return (
    <button type="button" onClick={onClick} disabled={disabled} className={cx(layout, "m-0 cursor-pointer border-0 bg-white outline-none hover:bg-canvas focus-visible:bg-canvas disabled:cursor-default disabled:hover:bg-white")}>
      {body}
    </button>
  );
}

/** An on/off switch. */
export function Toggle({ on, label, disabled, onChange }: { readonly on: boolean; readonly label: string; readonly disabled?: boolean; readonly onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={cx(
        "relative m-0 h-4.5 w-7.5 shrink-0 cursor-pointer rounded-full border-0 p-0 outline-none transition-colors focus-visible:shadow-[0_0_0_3px_rgb(28_25_23/0.12)] disabled:cursor-default disabled:opacity-45",
        on ? "bg-ink" : "bg-[#d6d3d1]",
      )}
    >
      <span className={cx("absolute top-0.5 size-3.5 rounded-full bg-white transition-[left]", on ? "left-3.5" : "left-0.5")} />
    </button>
  );
}

/** A small label at a row's end, such as a repository's access. */
export function Pill({ tone = "quiet", children }: { readonly tone?: "quiet" | "ok" | "wash"; readonly children: ReactNode }) {
  return (
    <span
      className={cx(
        "inline-flex h-5 shrink-0 items-center rounded-sm px-1.75 text-11 font-medium whitespace-nowrap",
        tone === "ok" ? "bg-ok-soft text-ok-ink" : tone === "wash" ? "bg-wash text-hat-ink" : "bg-subtle text-ink-2",
      )}
    >
      {children}
    </span>
  );
}

/** A full-width button under a list. */
export function BigButton({ icon, lead, primary = false, children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { readonly icon?: IconData; readonly lead?: ReactNode; readonly primary?: boolean; readonly children: ReactNode }) {
  return (
    <button
      type="button"
      className={cx(
        "m-0 mt-3 flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-lg border-0 font-sans text-14 font-medium outline-none focus-visible:shadow-focus disabled:cursor-default disabled:opacity-45",
        primary ? "bg-ink text-white hover:bg-ink/90" : "bg-white text-ink-2 shadow-tile hover:bg-canvas hover:text-ink",
      )}
      {...props}
    >
      {icon ? <Icon icon={icon} size={16} /> : lead}
      {children}
    </button>
  );
}

/** A quiet sentence under a group. */
export function Hint({ children, center = false, warn = false }: { readonly children: ReactNode; readonly center?: boolean; readonly warn?: boolean }) {
  return <p className={cx("m-0 mt-2 text-12 leading-[1.5]", warn ? "text-bad" : "text-ink-3", center && "text-center")}>{children}</p>;
}

/** What an empty list says, in its place. */
export function Empty({ children }: { readonly children: ReactNode }) {
  return <p className="m-0 rounded-[14px] border border-dashed border-line-2 px-3.5 py-4 text-center text-13 text-ink-3">{children}</p>;
}

/** A save or load problem, above what it is about. */
export function Problem({ children }: { readonly children: ReactNode }) {
  return (
    <p role="alert" className="m-0 mb-3 rounded-field bg-bad-soft px-3 py-2 text-13 text-bad-ink">
      {children}
    </p>
  );
}

/** A quiet action at a row's end, such as Edit. */
export function RowButton({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { readonly children: ReactNode }) {
  return (
    <button
      type="button"
      className="m-0 inline-flex h-7 shrink-0 cursor-pointer items-center rounded-md border-0 bg-transparent px-2 font-sans text-13 font-medium text-ink-2 outline-none hover:bg-subtle hover:text-ink focus-visible:shadow-focus disabled:cursor-default disabled:opacity-45"
      {...props}
    >
      {children}
    </button>
  );
}
