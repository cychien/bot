import { MinusSignIcon, PlusIcon } from "@hugeicons/core-free-icons";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconButton } from "./ui/button";

export interface Area {
  width: number;
  height: number;
  zoom: number;
}

const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

/** The desk a page or a picture lies on. At 100% it fits the panel, whatever the panel's size. */
export function Stage({ children, pages }: { children: (area: Area) => ReactNode; pages?: number }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [zoom, setZoom] = useState(1);
  const [page, setPage] = useState(1);

  useLayoutEffect(() => {
    const el = scroller.current!;
    const measure = () => {
      const margin = el.clientWidth < 600 ? 24 : 56;
      setSize({ width: Math.max(1, el.clientWidth - margin), height: Math.max(1, el.clientHeight - margin) });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const place = useRef({ top: 0, middle: 0.5 });
  useLayoutEffect(() => {
    const el = scroller.current!;
    const { top, middle } = place.current;
    el.scrollTop = top * el.scrollHeight;
    el.scrollLeft = middle * el.scrollWidth - el.clientWidth / 2;
  }, [size, zoom]);

  function readPlace() {
    const el = scroller.current!;
    place.current = { top: el.scrollTop / el.scrollHeight, middle: (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth };
    if (!pages) return;
    const middle = el.getBoundingClientRect().top + el.clientHeight / 2;
    const passed = Array.from(el.querySelectorAll("[data-page]")).filter(sheet => sheet.getBoundingClientRect().top <= middle);
    setPage(Math.max(1, passed.length));
  }

  return (
    <div className="relative flex min-h-0 flex-1 bg-subtle">
      <div ref={scroller} onScroll={readPlace} className="isolate min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain [scrollbar-gutter:stable]">
        <div className="flex min-h-full w-max min-w-full flex-col items-center justify-center gap-3 p-3 pb-18 sm:gap-5 sm:p-7 sm:pb-18">
          {size && children({ ...size, zoom })}
        </div>
      </div>
      <div role="group" aria-label="View" className="glass absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center rounded-full p-1 text-12 text-ink-2 tabular-nums select-none">
        {pages && pages > 1 && <span className="mr-1 border-0 border-r border-solid border-line-2 pr-2.5 pl-2.5 whitespace-nowrap">{page} / {pages}</span>}
        <IconButton icon={MinusSignIcon} iconSize={16} className="rounded-full" label="Zoom out" disabled={zoom === ZOOMS[0]} onClick={() => setZoom(ZOOMS[ZOOMS.indexOf(zoom) - 1]!)} />
        <button type="button" title="Fit to the panel" onClick={() => setZoom(1)} className="m-0 w-11 border-0 bg-transparent p-0 text-center font-sans text-12 text-inherit outline-none focus-visible:shadow-focus">{zoom * 100}%</button>
        <IconButton icon={PlusIcon} iconSize={16} className="rounded-full" label="Zoom in" disabled={zoom === ZOOMS.at(-1)} onClick={() => setZoom(ZOOMS[ZOOMS.indexOf(zoom) + 1]!)} />
      </div>
    </div>
  );
}

export interface Sheet {
  width: number;
  height: number;
  /** Fills `host` at `width` CSS pixels, and gives back what undoes it. */
  draw: (host: HTMLElement, width: number) => () => void;
}

const READING_WIDTH = 1100;

/** Pages one under another, each drawn only while it is near the reader. */
export function Pages({ sheets }: { sheets: Sheet[] }) {
  const widest = Math.max(...sheets.map(sheet => sheet.width));
  return (
    <Stage pages={sheets.length}>
      {({ width, zoom }) => {
        const scale = Math.min(READING_WIDTH, width) * zoom / widest;
        return sheets.map((sheet, i) => <Page key={i} sheet={sheet} label={`Page ${i + 1}`} width={Math.round(sheet.width * scale)} />);
      }}
    </Stage>
  );
}

function Page({ sheet, label, width }: { sheet: Sheet; label: string; width: number }) {
  const host = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(entries => setNear(entries.at(-1)!.isIntersecting), { root: host.current!.closest(".overflow-auto"), rootMargin: "100% 0px" });
    observer.observe(host.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (near) return sheet.draw(host.current!, width);
  }, [near, sheet, width]);
  return <div ref={host} data-page role="img" aria-label={label} className="shrink-0 overflow-hidden bg-white shadow-sheet" style={{ width, height: Math.round(width * sheet.height / sheet.width) }} />;
}
