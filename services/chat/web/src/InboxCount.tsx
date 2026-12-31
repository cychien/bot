import { useState } from "react";
import { cx } from "./ui/cx";
import { Swap } from "./ui/motion";

/** How many the Inbox lists, in the color of what needs the owner while any of them does. */
export function InboxCount({ count, needs }: { count: number; needs: number }) {
  const [shown, setShown] = useState({ count, needs });
  if (count > 0 && (count !== shown.count || needs !== shown.needs)) setShown({ count, needs });
  return (
    <span
      role={count > 0 ? "img" : undefined}
      aria-label={count > 0 ? `${count} in your inbox${needs > 0 ? `, ${needs} need you` : ""}` : undefined}
      aria-hidden={count === 0}
      className={cx(
        "block min-w-4 overflow-hidden rounded-full px-1 text-center text-[11px] leading-4 font-medium text-white tabular-nums transition-[scale,opacity,background-color] duration-150 motion-reduce:transition-opacity pointer-coarse:text-[13px]",
        shown.needs > 0 ? "bg-attn" : "bg-ok-ink",
        count === 0 && "scale-50 opacity-0",
      )}
    >
      <Swap roll text={shown.count > 99 ? "99+" : String(shown.count)} className="align-top" />
    </span>
  );
}
