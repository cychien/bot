import { Component, createRef, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cx } from "./cx";

export const CLOSE_MS = 150;
const SWAP_MS = 200;
const ENTER_MS = 240;

type Curve = "out" | "in-out" | "sheet";

/** Plays `frames` on one of app.css's curves; nothing moves for a person who asked for less motion. */
export function move(el: Element, frames: Keyframe[], duration: number, { curve = "out", ...options }: KeyframeAnimationOptions & { curve?: Curve } = {}): Animation | undefined {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const easing = getComputedStyle(document.documentElement).getPropertyValue(`--ease-${curve}`);
  return el.animate(frames, { duration, easing, ...options });
}

/** Stays true for `ms` after `on` ends, so what it shows can leave before it unmounts. */
export function useLinger(on: boolean, ms: number): boolean {
  const [held, setHeld] = useState(on);
  if (on && !held) setHeld(true);
  useEffect(() => {
    if (on || !held) return;
    const timer = window.setTimeout(() => setHeld(false), ms);
    return () => window.clearTimeout(timer);
  }, [on, held, ms]);
  return on || held;
}

/** True once `on` has held for `ms`. */
export function useLasting(on: boolean, ms: number): boolean {
  const [lasted, setLasted] = useState(false);
  if (!on && lasted) setLasted(false);
  useEffect(() => {
    if (!on) return;
    const timer = window.setTimeout(() => setLasted(true), ms);
    return () => window.clearTimeout(timer);
  }, [on, ms]);
  return on && lasted;
}

interface SmoothHeightProps {
  readonly open?: boolean;
  readonly duration?: number;
  readonly children: ReactNode;
}

/** Grows and shrinks with its content, so what is below moves instead of jumping. */
export class SmoothHeight extends Component<SmoothHeightProps> {
  private readonly outer = createRef<HTMLDivElement>();
  private readonly inner = createRef<HTMLDivElement>();
  private motion?: Animation;
  private target = 0;

  override getSnapshotBeforeUpdate(): number {
    return this.outer.current!.getBoundingClientRect().height;
  }

  override componentDidUpdate(_props: SmoothHeightProps, _state: unknown, before: number): void {
    const target = this.props.open === false ? 0 : this.inner.current!.getBoundingClientRect().height;
    if (this.motion?.playState === "running" && Math.abs(target - this.target) < 1) return;
    this.motion?.cancel();
    this.target = target;
    if (Math.abs(target - before) < 1) return;
    this.motion = move(
      this.outer.current!,
      [{ height: `${before}px`, overflow: "clip" }, { height: `${target}px`, overflow: "clip" }],
      this.props.duration ?? (this.props.open === false ? CLOSE_MS : SWAP_MS),
    );
  }

  override render() {
    return (
      <div ref={this.outer} className={cx(this.props.open === false && "h-0 overflow-clip")}>
        <div ref={this.inner} className="flow-root">{this.props.children}</div>
      </div>
    );
  }
}

/** A disclosure's content: it pushes what is below away as it opens, and stays drawn until it has closed. */
export function Fold({ open, children }: { readonly open: boolean; readonly children: () => ReactNode }) {
  const shown = useLinger(open, CLOSE_MS);
  return <SmoothHeight open={open}>{shown && children()}</SmoothHeight>;
}

interface SlideRowsProps {
  readonly className?: string;
  readonly children: ReactNode;
}

/** Rows that slide to their new places when others come or go. */
export class SlideRows extends Component<SlideRowsProps> {
  private readonly list = createRef<HTMLDivElement>();
  private slides: (Animation | undefined)[] = [];

  private places(): Map<Element, number> {
    const list = this.list.current!;
    const top = list.getBoundingClientRect().top;
    return new Map([...list.children].map((row) => [row, row.getBoundingClientRect().top - top]));
  }

  override getSnapshotBeforeUpdate(): Map<Element, number> {
    return this.places();
  }

  override componentDidUpdate(_props: SlideRowsProps, _state: unknown, before: Map<Element, number>): void {
    for (const slide of this.slides) slide?.cancel();
    this.slides = [...this.places()].flatMap(([row, top]) => {
      const by = (before.get(row) ?? top) - top;
      return Math.abs(by) < 1 ? [] : [move(row, [{ translate: `0 ${by}px` }, { translate: "0 0" }], SWAP_MS)];
    });
  }

  override render() {
    return <div ref={this.list} className={this.props.className}>{this.props.children}</div>;
  }
}

/** Text that cross-fades when it changes; `roll` slides it like a counter instead. `children` draws the text now. */
export function Swap({ text, children = text, roll = false, className, textClassName }: {
  readonly text: string;
  readonly children?: ReactNode;
  readonly roll?: boolean;
  readonly className?: string;
  readonly textClassName?: string | undefined;
}) {
  const [now, setNow] = useState(text);
  const [last, setLast] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  if (text !== now) {
    setNow(text);
    setLast(now);
    setLeaving(true);
  }
  const kind = roll ? (Number(now) < Number(last) ? "swap-roll" : "swap-roll-back") : "swap-fade";
  return (
    <span className={cx("relative inline-grid min-w-0", className)}>
      <span key={now} className={cx("min-w-0 truncate", last !== null && kind)}>
        <span className={textClassName}>{children}</span>
      </span>
      {leaving && last !== null && (
        <span key={`${last}:${now}`} aria-hidden="true" onAnimationEnd={(event) => event.target === event.currentTarget && setLeaving(false)} className={cx("swap-out pointer-events-none absolute inset-0 whitespace-nowrap", kind)}>
          <span className={textClassName}>{last}</span>
        </span>
      )}
    </span>
  );
}

/** Opens room for a row that has just joined a conversation; a sent message also rises from the composer. */
export function useEntrance<T extends HTMLElement>(entering: boolean, rise = false) {
  const row = useRef<T>(null);
  useLayoutEffect(() => {
    const el = row.current;
    if (!entering || !el) return;
    const gap = parseFloat(getComputedStyle(el.parentElement!).rowGap) || 0;
    const [from, to] = rise ? [{ translate: "0 28px", scale: 0.97, transformOrigin: "100% 100%" }, { translate: "0 0", scale: 1, transformOrigin: "100% 100%" }] : [{}, {}];
    move(el, [{ height: "0px", marginTop: `${-gap}px`, opacity: 0, ...from }, { height: `${el.offsetHeight}px`, opacity: 1, ...to }], ENTER_MS);
  }, []);
  return row;
}
