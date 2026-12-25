import { ArrowLeft01Icon } from "@hugeicons/core-free-icons";
import { type ComponentProps, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { IconButton } from "./button";
import { cx } from "./cx";

/** A round button that floats in a phone's top bar. */
export function BarButton({ className, ...props }: ComponentProps<typeof IconButton>) {
  return <IconButton {...props} className={cx("max-md:glass max-md:size-10 max-md:rounded-full max-md:text-ink pointer-coarse:max-md:size-11", className)} />;
}

interface PageProps {
  readonly title: string;
  /** Drawn in place of the large title. */
  readonly mark?: ReactNode;
  /** Leads back to the page beneath. One at the root of a phone's tab has none. */
  readonly onBack?: (() => void) | undefined;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}

/** A page of its own. On a phone the title starts large and moves into the bar at the top once it has scrolled away. */
export function Page({ title, mark, onBack, actions, children }: PageProps) {
  const id = useId();
  const page = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [passed, setPassed] = useState(false);

  useEffect(() => {
    // A page kept out of view has no title to measure.
    const observer = new IntersectionObserver(([entry]) => entry!.boundingClientRect.height && setPassed(!entry!.isIntersecting), { root: page.current, rootMargin: `-${bar.current!.offsetHeight}px 0px 0px` });
    observer.observe(heading.current!);
    return () => observer.disconnect();
  }, []);

  return (
    <section aria-labelledby={id} className="relative h-full bg-white font-sans text-14 text-ink antialiased">
      <header ref={bar} className="page-bar absolute inset-x-0 top-0 z-20 grid h-[calc(--spacing(14)+var(--inset-top))] grid-cols-[1fr_auto_1fr] items-center gap-2 px-4 pt-[var(--inset-top)] md:hidden">
        <span className="flex">{onBack && <BarButton icon={ArrowLeft01Icon} label="Back" onClick={onBack} />}</span>
        <span aria-hidden="true" onClick={() => page.current!.scrollTo({ top: 0, behavior: "smooth" })} className={cx("truncate text-16 font-semibold transition-opacity duration-200", !passed && "pointer-events-none opacity-0")}>{title}</span>
        <span className="flex justify-end gap-2">{actions}</span>
      </header>
      <div ref={page} data-page className="h-full overflow-y-auto overscroll-contain">
        <div className="mx-auto w-full max-w-180 px-5 pt-[calc(--spacing(15.5)+var(--inset-top))] pb-[calc(--spacing(10)+max(var(--tab-bar),env(safe-area-inset-bottom,0px)))] md:px-8 md:pt-11">
          <h2 id={id} ref={heading} className="m-0 mb-5 text-28 leading-[1.2] font-bold tracking-[-0.025em] md:mb-7 md:text-24 md:leading-[1.25] md:font-semibold">{mark ?? title}</h2>
          {children}
        </div>
      </div>
    </section>
  );
}
