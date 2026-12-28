import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { Drawer } from "@base-ui/react/drawer";
import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { memo, type ReactNode, type RefObject, useRef } from "react";
import { IconButton } from "./button";
import { isTouch, useNarrow } from "./media";

interface DialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly tile?: ReactNode;
  readonly width?: number;
  /** What has the focus at first, where that is not to be the first field. */
  readonly initialFocus?: RefObject<HTMLElement | null>;
  readonly children?: ReactNode;
  readonly footer?: ReactNode;
}

/**
 * A centered dialog on wider screens, and on phones a sheet from the bottom that a swipe puts away. `tile` is the mark
 * beside the title; `footer` holds its actions.
 */
export function Dialog(props: DialogProps) {
  return useNarrow() ? <Sheet {...props} /> : <Centered {...props} />;
}

const SWIPED = "--drawer-swipe-progress";

/** Lets the body know how far a swipe has put the sheet away: app.css dims it along with the backdrop. */
function dimBody(backdrop: HTMLElement | null) {
  if (!backdrop) return;
  const observer = new MutationObserver(() => document.body.style.setProperty(SWIPED, backdrop.style.getPropertyValue(SWIPED)));
  observer.observe(backdrop, { attributeFilter: ["style"] });
  return () => {
    observer.disconnect();
    document.body.style.removeProperty(SWIPED);
  };
}

function Sheet({ open, onOpenChange, title, description, tile, initialFocus, children, footer }: DialogProps) {
  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange}>
      <Drawer.Portal>
        <Drawer.Backdrop ref={dimBody} className="sheet-backdrop absolute inset-0 z-50" />
        <Drawer.Viewport className="sheet-room absolute inset-x-0 top-0 z-50 flex items-end">
          <SheetPopup open={open} initialFocus={initialFocus}>
            <span aria-hidden="true" className="absolute top-1.5 left-1/2 h-1.25 w-9 -translate-x-1/2 rounded-full bg-ink/20" />
            <div className="flex shrink-0 items-center gap-3 px-5 pt-6 pb-1">
              {tile ? <span className="grid size-11 shrink-0 place-items-center rounded-field bg-canvas text-ink-2 shadow-tile">{tile}</span> : null}
              <div className="min-w-0 flex-1">
                <Drawer.Title className="m-0 text-20 leading-[1.3] font-semibold tracking-[-0.015em] text-ink">{title}</Drawer.Title>
                {description ? <Drawer.Description className="m-0 mt-0.5 text-13 text-ink-3">{description}</Drawer.Description> : null}
              </div>
              <Drawer.Close render={<IconButton icon={Cancel01Icon} label="Close" iconSize={14} strokeWidth={2} className="self-start max-md:bg-subtle max-md:text-ink-2" />} />
            </div>
            <Drawer.Content className="grid min-h-0 gap-4 overflow-y-auto overscroll-contain px-5 pt-4 pb-1 empty:hidden">{children}</Drawer.Content>
            {footer ? <div className="shrink-0 px-5 pt-4"><DialogActions>{footer}</DialogActions></div> : null}
          </SheetPopup>
        </Drawer.Viewport>
        {/* Safari paints the area behind its toolbar in the colour of what is fixed above it, if that is over 10px high. */}
        <span aria-hidden="true" className="pointer-events-none fixed inset-x-0 bottom-0 z-50 h-3 bg-white" />
      </Drawer.Portal>
    </Drawer.Root>
  );
}

function Centered({ open, onOpenChange, title, description, tile, width = 448, initialFocus, children, footer }: DialogProps) {
  return (
    <BaseDialog.Root open={open} onOpenChange={onOpenChange}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className="fixed inset-0 z-50 bg-ink/22 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <BaseDialog.Viewport className="fixed inset-x-0 top-0 bottom-(--keyboard) z-50 grid place-items-center-safe overflow-y-auto p-6 transition-[bottom] duration-400 ease-keyboard">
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
            {footer ? <div className="mt-4"><DialogActions>{footer}</DialogActions></div> : null}
          </Popup>
        </BaseDialog.Viewport>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}

// Both popups keep the last open content until Base UI unmounts the portal after the exit transition.
const SheetPopup = memo(function SheetPopup({ initialFocus, children }: { open: boolean; initialFocus: RefObject<HTMLElement | null> | undefined; children: ReactNode }) {
  const popup = useRef<HTMLDivElement>(null);
  return (
    <Drawer.Popup ref={popup} initialFocus={initialFocus ?? popup} className="sheet relative flex max-h-full w-full flex-col rounded-t-[34px] bg-white font-sans text-15 text-ink shadow-dialog outline-none [color-scheme:light]">
      {children}
    </Drawer.Popup>
  );
}, (_, next) => !next.open);

const FIELDS = ":is(input:not([type=file], [type=checkbox], [type=radio], [readonly]), textarea):enabled";

const Popup = memo(function Popup({ width, initialFocus, children }: { open: boolean; width: number; initialFocus: RefObject<HTMLElement | null> | undefined; children: ReactNode }) {
  const popup = useRef<HTMLDivElement>(null);
  const firstField = () => (isTouch() ? null : popup.current!.querySelector<HTMLElement>(FIELDS));
  return (
    <BaseDialog.Popup
      ref={popup}
      initialFocus={initialFocus ?? firstField}
      style={{ maxWidth: width }}
      className="relative w-full rounded-dialog bg-white p-6 pb-5 font-sans text-15 text-ink shadow-dialog outline-none [color-scheme:light] transition-[opacity,scale] duration-150 data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-starting-style:scale-[0.98] data-starting-style:opacity-0"
    >
      {children}
    </BaseDialog.Popup>
  );
}, (_, next) => !next.open);

/** The buttons that end a dialog: at its right, with a red one that comes first at its left edge, and on a phone side by
 * side across the sheet, on a second line where their words need it. */
export function DialogActions({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex items-center justify-end gap-2 md:[&>.text-bad:first-child]:-ml-3.5 md:[&>.text-bad:first-child]:mr-auto max-md:flex-wrap max-md:gap-2.5 max-md:[&>*]:m-0 max-md:[&>*]:flex-1 max-md:[&>*]:px-3 max-md:[&>.bg-transparent]:bg-subtle max-md:[&>.text-ink-2]:text-ink pointer-coarse:max-md:[&>*]:h-12.5">
      {children}
    </div>
  );
}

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
