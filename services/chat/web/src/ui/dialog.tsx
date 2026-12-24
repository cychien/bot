import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { memo, type ReactNode, type RefObject } from "react";
import { cx } from "./cx";
import { IconButton } from "./button";

const MOTION = "transition-[opacity,scale,translate] duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0 sm:data-ending-style:scale-[0.98] sm:data-starting-style:scale-[0.98] max-sm:data-ending-style:translate-y-4 max-sm:data-starting-style:translate-y-4";

/**
 * A centered dialog on wider screens and a sheet from the bottom on phones. `tile` is the mark beside the title;
 * `footer` holds its actions, right-aligned.
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  tile,
  width = 448,
  initialFocus,
  children,
  footer,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly tile?: ReactNode;
  readonly width?: number;
  /** What has the focus at first, where that is not to be the first thing that can. */
  readonly initialFocus?: RefObject<HTMLElement | null>;
  readonly children?: ReactNode;
  readonly footer?: ReactNode;
}) {
  return (
    <BaseDialog.Root open={open} onOpenChange={onOpenChange}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className="fixed inset-0 z-50 bg-ink/22 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <BaseDialog.Viewport className="fixed inset-0 z-50 grid place-items-center overflow-y-auto p-6 max-sm:place-items-end max-sm:p-0 max-sm:pt-12">
          <Popup open={open} width={width} initialFocus={initialFocus}>
            <div className="flex items-center gap-3">
              {tile ? <span className="grid size-10 shrink-0 place-items-center rounded-field bg-canvas text-ink-2 shadow-tile">{tile}</span> : null}
              <div className="min-w-0">
                <BaseDialog.Title className="m-0 text-17 font-semibold tracking-[-0.01em] text-ink">{title}</BaseDialog.Title>
                {description ? <BaseDialog.Description className="m-0 text-13 text-ink-3">{description}</BaseDialog.Description> : null}
              </div>
              <BaseDialog.Close render={<IconButton icon={Cancel01Icon} label="Close" iconSize={14} className="ml-auto -translate-y-1 self-start" />} />
            </div>
            {children ? <div className="mt-5 grid gap-4">{children}</div> : null}
            {footer ? <div className="mt-4 flex items-center justify-end gap-2">{footer}</div> : null}
          </Popup>
        </BaseDialog.Viewport>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}

// Keep the last open content until Base UI unmounts the portal after the exit transition.
const Popup = memo(function Popup({ width, initialFocus, children }: { open: boolean; width: number; initialFocus: RefObject<HTMLElement | null> | undefined; children: ReactNode }) {
  return (
    <BaseDialog.Popup
      initialFocus={initialFocus ?? true}
      style={{ maxWidth: width }}
      className={cx(
        "relative w-full bg-white p-6 pb-5 font-sans text-15 text-ink [color-scheme:light] shadow-dialog outline-none sm:rounded-dialog max-sm:rounded-t-dialog max-sm:pb-[max(--spacing(5),env(safe-area-inset-bottom))]",
        MOTION,
      )}
    >
      {children}
    </BaseDialog.Popup>
  );
}, (_, next) => !next.open);

/** A line under a dialog's body: a small icon and a quiet sentence. */
export function DialogNote({ icon, children }: { readonly icon: ReactNode; readonly children: ReactNode }) {
  return (
    <p className="m-0 -mt-1.5 flex items-start gap-2 text-12 text-ink-3">
      <span className="mt-0.5">{icon}</span>
      <span>{children}</span>
    </p>
  );
}

/** Numbered instructions in a dialog. */
export function Steps({ children }: { readonly children: ReactNode }) {
  return <ol className="m-0 grid list-none gap-4 p-0">{children}</ol>;
}

export function Step({ n, children }: { readonly n: number; readonly children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="grid size-5.5 shrink-0 place-items-center rounded-full bg-subtle text-12 font-semibold text-ink-2">{n}</span>
      <div className="min-w-0 flex-1 text-14 text-ink">{children}</div>
    </li>
  );
}
