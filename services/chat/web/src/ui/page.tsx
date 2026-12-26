import { ArrowLeft01Icon } from "@hugeicons/core-free-icons";
import { type ComponentProps, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { IconButton } from "./button";
import { cx } from "./cx";

/** A round button that floats in a phone's top bar. */
export function BarButton({ className, ...props }: ComponentProps<typeof IconButton>) {
  return <IconButton {...props} className={cx("max-md:glass max-md:size-10 max-md:rounded-full max-md:text-ink pointer-coarse:max-md:size-11", className)} />;
}

/** How much of the large title must show for the small one to stay away. */
const SEEN = 0.8;

interface PageProps {
  readonly title: string;
  /** Drawn in place of the large title. */
  readonly mark?: ReactNode;
  /** Leads back to the page beneath. One at the root of a phone's tab has none. */
  readonly onBack?: (() => void) | undefined;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}

/** A page of its own. On a phone its large title, beside the actions, turns small once the page scrolls. The title of a
 * page above another is always small, beside the way back. */
export function Page({ title, mark, onBack, actions, children }: PageProps) {
  const id = useId();
  const page = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [passed, setPassed] = useState(false);

  useEffect(() => {
    // A page kept out of view has no title to measure.
    const observer = new IntersectionObserver(([entry]) => entry!.boundingClientRect.height && setPassed(entry!.intersectionRatio < SEEN), { root: page.current, rootMargin: `-${getComputedStyle(bar.current!).paddingTop} 0px 0px`, threshold: SEEN });
    observer.observe(heading.current!);
    return () => observer.disconnect();
  }, []);

  const small = onBack !== undefined || passed;
  return (
    <section aria-labelledby={id} className="relative h-full font-sans text-14 text-ink antialiased">
      <header ref={bar} data-small={small || undefined} className="page-bar absolute inset-x-0 top-0 z-20 grid h-[calc(--spacing(14)+var(--inset-top))] grid-cols-[1fr_auto_1fr] items-center gap-2 px-4 pt-[var(--inset-top)] md:hidden">
        <span className="flex">{onBack && <BarButton icon={ArrowLeft01Icon} label="Back" onClick={onBack} />}</span>
        <span aria-hidden="true" onClick={() => page.current!.scrollTo({ top: 0, behavior: "smooth" })} className={cx("truncate text-16 font-semibold transition-opacity duration-200", !small && "pointer-events-none opacity-0")}>{title}</span>
        <span className="flex justify-end gap-2">{actions}</span>
      </header>
      <div ref={page} data-page className="h-full overflow-y-auto overscroll-contain">
        <div className="mx-auto w-full max-w-180 px-5 pt-[calc(--spacing(2.75)+var(--inset-top))] pb-[calc(--spacing(10)+max(var(--tab-bar),env(safe-area-inset-bottom,0px)))] md:px-8 md:pt-11">
          <h2 id={id} ref={heading} className={cx("m-0 mb-5 text-28 leading-[1.2] font-bold tracking-[-0.025em] transition-opacity duration-200 md:opacity-100", passed && "opacity-0", !!actions && "max-md:pr-14", onBack && "max-md:h-7 max-md:opacity-0", "md:mb-7 md:text-24 md:leading-[1.25] md:font-semibold")}>{mark ?? title}</h2>
          {children}
        </div>
      </div>
    </section>
  );
}
