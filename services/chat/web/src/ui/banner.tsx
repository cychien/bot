import type { ReactNode } from "react";
import { cx } from "./cx";

/** A line above the composer about the session, with what can be done about it. */
export function Banner({ tone = "quiet", action, children }: { tone?: "quiet" | "bad"; action?: ReactNode; children: ReactNode }) {
  return (
    <div role="status" className={cx("thread mx-auto mt-2 flex items-center gap-3 rounded-field px-3.5 py-2 text-13", tone === "bad" ? "bg-bad-soft text-bad-ink" : "bg-subtle text-ink-2")}>
      <span className="min-w-0 flex-1">{children}</span>
      {action}
    </div>
  );
}
