import { useState } from "react";
import { cx } from "./ui/cx";
import { Swap } from "./ui/motion";

const LEAVES = "transition-[scale,opacity] duration-150 motion-reduce:transition-opacity";
const LEFT = "scale-50 opacity-0";

/** What waits in the Inbox: how many things need the owner, else a dot for new results. */
export function InboxCount({ needs, unread }: { needs: number; unread: number }) {
  const [shown, setShown] = useState(needs);
  if (needs > 0 && needs !== shown) setShown(needs);
  const count = needs > 0;
  const dot = !count && unread > 0;
  return (
    <span className="grid place-items-center *:[grid-area:1/1]">
      <span
        role={count ? "img" : undefined}
        aria-label={count ? `${needs} need you` : undefined}
        aria-hidden={!count}
        className={cx(LEAVES, "min-w-4 overflow-hidden rounded-full bg-attn px-1 text-center text-[11px] leading-4 pointer-coarse:text-[13px] font-medium text-white tabular-nums", !count && LEFT)}
      >
        <Swap roll text={shown > 99 ? "99+" : String(shown)} className="align-top" />
      </span>
      <span role={dot ? "img" : undefined} aria-label={dot ? "New results" : undefined} aria-hidden={!dot} title={dot ? "New results" : undefined} className={cx(LEAVES, "size-2 rounded-full bg-ok", !dot && LEFT)} />
    </span>
  );
}
