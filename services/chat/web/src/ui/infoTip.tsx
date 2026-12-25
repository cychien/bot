import { Popover } from "@base-ui/react/popover";
import { InformationCircleIcon } from "@hugeicons/core-free-icons";
import { type ReactNode, useState } from "react";
import { Icon } from "./icon";

/** A small mark whose explanation opens on hover, on keyboard focus, and on a tap. */
export function InfoTip({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        type="button"
        openOnHover
        delay={120}
        aria-label={label}
        onFocus={(event) => event.currentTarget.matches(":focus-visible") && setOpen(true)}
        onBlur={() => setOpen(false)}
        className="relative m-0 grid size-5 shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-ink-3 outline-none after:absolute after:-inset-2 hover:text-ink focus-visible:shadow-focus data-popup-open:text-ink"
      >
        <Icon icon={InformationCircleIcon} size={15} />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" alignOffset={-8} sideOffset={6} collisionPadding={12} className="z-50 max-w-(--available-width)">
          <Popover.Popup
            initialFocus={false}
            finalFocus={false}
            aria-label={label}
            className="w-76 max-w-full origin-(--transform-origin) rounded-lg bg-white px-3.5 py-3 font-sans text-13 text-ink-2 shadow-pop outline-none transition-[opacity,scale] duration-100 data-ending-style:opacity-0 data-starting-style:scale-[0.98] data-starting-style:opacity-0 [&_p]:m-0 [&_p+p]:mt-2"
          >
            {children}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
