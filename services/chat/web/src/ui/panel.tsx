import { ArrowDown01Icon, ArrowRight01Icon, SourceCodeIcon } from "@hugeicons/core-free-icons";
import { type ButtonHTMLAttributes, type ComponentType, type ReactNode, useState } from "react";
import routine from "../assets/routine.svg?inline";
import skill from "../assets/skill.svg?inline";
import trigger from "../assets/trigger.svg?inline";
import worktree from "../assets/worktree.svg?inline";
import { Button } from "./button";
import { cx } from "./cx";
import { Icon, type IconData } from "./icon";
import { isTouch } from "./media";

/** A titled part of a side panel: a quiet heading, an optional action beside it, then its content. */
export function Group({ title, count, action, children, compact = false, className }: { readonly title: ReactNode; readonly count?: number | undefined; readonly action?: ReactNode; readonly children: ReactNode; readonly compact?: boolean; readonly className?: string }) {
  return (
    <section className={cx("first:mt-0", compact ? "mt-4" : "mt-5.5", className)}>
      <div className={cx("flex items-center gap-1.5 text-12 font-medium text-ink-3", compact ? "mb-1 min-h-7" : "mb-2 min-h-5", "pointer-coarse:text-13")}>
        <h3 className="m-0 text-12 font-medium pointer-coarse:text-13">{title}</h3>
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
      className="reach m-0 cursor-pointer rounded-sm border-0 bg-transparent px-1 py-0 font-sans text-12 font-medium text-ink-2 pointer-coarse:text-13 outline-none [--reach:10px] hover:text-ink focus-visible:shadow-focus disabled:cursor-default disabled:opacity-45"
      {...props}
    >
      {children}
    </button>
  );
}

/** A list that starts with its first `limit` items and opens to all of them. */
export function Expandable<T>({ items, limit, label, children }: { readonly items: readonly T[]; readonly limit: number; readonly label: string; readonly children: (shown: readonly T[]) => ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const hidden = items.length - limit;
  return (
    <>
      {children(expanded ? items : items.slice(0, limit))}
      {hidden > 0 && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={expanded ? `Show fewer ${label}` : `Show ${hidden} more ${label}`}
          onClick={() => setExpanded(!expanded)}
          className="-mx-2 mt-1.5 mb-0 flex h-8 pointer-coarse:h-11 pointer-coarse:text-13 w-[calc(100%+--spacing(4))] cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2 text-left font-sans text-12 font-medium text-ink-3 outline-none hover:bg-canvas hover:text-ink focus-visible:shadow-focus"
        >
          <span className="grid w-4 shrink-0 place-items-center">
            <Icon icon={ArrowDown01Icon} size={14} className={cx(expanded && "rotate-180")} />
          </span>
          {expanded ? "Show less" : `Show ${hidden} more`}
        </button>
      )}
    </>
  );
}

/** Rows in one bordered card, each divided from the one before. */
export function List({ children }: { readonly children: ReactNode }) {
  return <div className="overflow-hidden rounded-[14px] bg-white shadow-card [&>*+*]:border-0 [&>*+*]:border-t [&>*+*]:border-solid [&>*+*]:border-line">{children}</div>;
}

export const ROW_PADDING = "px-3 py-2 pointer-coarse:px-4 pointer-coarse:py-2.5";

const PEBBLES = { routine, trigger, skill, worktree };

export function Pebble({ kind, size = 32 }: { kind: keyof typeof PEBBLES; size?: number }) {
  return <img src={PEBBLES[kind]} alt="" width={size} height={size} className="block shrink-0" />;
}

type RowIconProps = { kind: keyof typeof PEBBLES | "ability"; image?: string } | { icon: IconData } | { logo: ComponentType<{ size: number }> };

export function RowIcon(props: RowIconProps) {
  const [broken, setBroken] = useState<string | null>(null);
  const image = "image" in props && props.image !== broken ? props.image : undefined;
  if (!image && "kind" in props && props.kind !== "ability") {
    return <Pebble kind={props.kind} />;
  }
  const ability = !image && "kind" in props;
  const size = 19;
  return (
    <span className={cx("grid size-8 shrink-0 place-items-center rounded-md", ability ? "bg-ability-soft text-ability-ink" : "icon" in props ? "bg-bubble text-ink-2" : "bg-white shadow-tile")}>
      {image ? (
        <img src={image} alt="" width={size} height={size} className="object-contain" onError={() => setBroken(image)} />
      ) : "logo" in props ? (
        <props.logo size={size} />
      ) : (
        <Icon icon={"icon" in props ? props.icon : SourceCodeIcon} size={size} />
      )}
    </span>
  );
}

/** Actions sit beside the row button so switches and other buttons have independent click targets. */
export function Row({
  lead,
  title,
  detail,
  trail,
  actions,
  onClick,
  disabled,
  warn = false,
}: {
  readonly lead?: ReactNode;
  readonly title: ReactNode;
  readonly detail?: ReactNode;
  readonly trail?: ReactNode;
  readonly actions?: ReactNode;
  readonly onClick?: () => void;
  readonly disabled?: boolean;
  readonly warn?: boolean;
}) {
  const body = (
    <>
      {lead}
      <span className="min-w-0 flex-1 leading-[1.4]">
        <span className="block truncate text-14 font-medium text-ink">{title}</span>
        {detail ? <span className={cx("block truncate text-12", warn ? "text-bad" : "text-ink-3")}>{detail}</span> : null}
      </span>
      {trail ?? (onClick && !actions ? <Icon icon={ArrowRight01Icon} size={16} className="text-ink-3" /> : null)}
    </>
  );
  const layout = cx(
    "flex min-h-10 min-w-0 items-center gap-3 text-left font-sans pointer-coarse:min-h-13",
    ROW_PADDING,
    actions ? "flex-1" : "w-full",
  );
  const content = onClick ? (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cx(layout, "m-0 cursor-pointer border-0 bg-transparent outline-none disabled:cursor-default", !actions && "enabled:hover:bg-canvas focus-visible:bg-canvas")}
    >
      {body}
    </button>
  ) : <div className={layout}>{body}</div>;
  if (!actions) return content;
  return (
    <div className={cx("flex items-center pr-3 pointer-coarse:pr-4 has-focus-visible:bg-canvas", onClick && "hover:has-enabled:bg-canvas")}>
      {content}
      {actions}
    </div>
  );
}

/** Has Safari draw a real iOS switch, with its haptic tick. */
const NATIVE_SWITCH = { switch: "" };

/** An on/off switch. */
export function Toggle({ on, label, disabled, onChange }: { readonly on: boolean; readonly label: string; readonly disabled?: boolean; readonly onChange: (on: boolean) => void }) {
  if (isTouch() && "switch" in HTMLInputElement.prototype) {
    return <input type="checkbox" {...NATIVE_SWITCH} aria-label={label} checked={on} disabled={disabled} onChange={() => onChange(!on)} className="m-0 shrink-0 accent-ink" />;
  }
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={cx(
        "relative m-0 h-4.5 w-7.5 shrink-0 cursor-pointer rounded-full border-0 p-0 outline-none transition-colors focus-visible:shadow-[0_0_0_3px_rgb(28_28_28/0.12)] disabled:cursor-default disabled:opacity-45 pointer-coarse:h-7.75 pointer-coarse:w-12.75",
        on ? "bg-ink" : "bg-[#d4d4d4]",
      )}
    >
      <span className={cx("absolute top-0.5 size-3.5 rounded-full bg-white transition-[left] pointer-coarse:size-6.75", on ? "left-3.5 pointer-coarse:left-5.5" : "left-0.5")} />
    </button>
  );
}

const PILL_TONES = {
  quiet: "bg-subtle text-ink-2",
  good: "bg-good-soft text-good-ink",
  wash: "bg-wash text-hat-ink",
  merged: "bg-ability-soft text-ability-ink",
};

/** A small label at a row's end, such as a repository's access. */
export function Pill({ tone = "quiet", children }: { readonly tone?: keyof typeof PILL_TONES; readonly children: ReactNode }) {
  return (
    <span
      className={cx(
        "inline-flex h-5 shrink-0 items-center rounded-sm px-1.75 text-11 font-medium whitespace-nowrap pointer-coarse:h-6 pointer-coarse:rounded-full pointer-coarse:px-2.25",
        PILL_TONES[tone],
      )}
    >
      {children}
    </span>
  );
}

export function ConnectedBadge() {
  return <Pill tone="good">Connected</Pill>;
}

/** At the end of a row that waits for the owner: what it opens. */
export function RowAction({ children }: { readonly children: ReactNode }) {
  return <span className="text-13 font-medium text-ink">{children}</span>;
}

/** A full-width button under a list. */
export function BigButton({ icon, lead, primary = false, children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { readonly icon?: IconData; readonly lead?: ReactNode; readonly primary?: boolean; readonly children: ReactNode }) {
  return (
    <button
      type="button"
      className={cx(
        "m-0 mt-3 flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-lg pointer-coarse:h-12.5 pointer-coarse:rounded-full border-0 font-sans text-14 font-medium outline-none focus-visible:shadow-focus disabled:cursor-default disabled:opacity-45",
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

export function Blank({ children, action }: { readonly children: ReactNode; readonly action: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-[14px] bg-canvas p-3.5">
      <p className="m-0 text-13 leading-[1.55] text-ink-2">{children}</p>
      {action}
    </div>
  );
}

/** An empty section: an example of what the owner could ask the bot to fill it with. */
export function Example({ say, onSay }: { readonly say: string; readonly onSay?: ((words: string) => void) | undefined }) {
  return (
    <div className="flex items-end justify-between gap-4 rounded-[14px] bg-canvas p-3.5">
      <p className="m-0 min-w-0 text-13 leading-[1.55] text-ink">
        <span className="mb-0.5 block text-12 leading-4 font-medium text-ink-3">Example</span>
        <q>{say}</q>
      </p>
      {onSay && <Button size="sm" title="Put this in the chat" onClick={() => onSay(say)}>Try it</Button>}
    </div>
  );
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
      className="m-0 inline-flex h-7 shrink-0 cursor-pointer items-center rounded-md border-0 bg-transparent px-2 font-sans text-13 pointer-coarse:h-9 pointer-coarse:rounded-full pointer-coarse:px-3 font-medium text-ink-2 outline-none hover:bg-subtle hover:text-ink focus-visible:shadow-focus disabled:cursor-default disabled:opacity-45"
      {...props}
    >
      {children}
    </button>
  );
}
