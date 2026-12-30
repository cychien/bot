import { Component, createRef, type ReactNode, type Ref, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { cx } from "./cx";

export const CLOSE_MS = 150;
const SWAP_MS = 200;

type Curve = "out" | "in-out" | "sheet" | "message";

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

const LONGEST_STEP_MS = 34;

/** Plays `motion` by the frames that are drawn: a page that is busy for a moment makes it longer, not jump. */
function playDrawnFrames(motion: Animation, duration: number): void {
  motion.pause();
  let last: number | undefined;
  const step = (now: number) => {
    if (motion.playState !== "paused") return;
    const at = Number(motion.currentTime) + (last === undefined ? 0 : Math.min(now - last, LONGEST_STEP_MS));
    last = now;
    if (at >= duration) return motion.finish();
    motion.currentTime = at;
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

const JOIN_MS = 250;
const RISE_PX = 14;

/** Lets a row join a conversation: what is before it glides up to make room while it rises into its place. With
 * `corner`, it also grows a little out of that corner, as a message does. */
export function join(el: HTMLElement, corner?: string): Animation | undefined {
  const room = el.offsetHeight + (parseFloat(getComputedStyle(el.parentElement!).rowGap) || 0) + parseFloat(getComputedStyle(el).marginBottom);
  const [from, to] = corner ? [{ scale: 0.96, transformOrigin: corner }, { scale: 1, transformOrigin: corner }] : [{}, {}];
  const motion = move(el, [{ marginTop: `${-room}px`, translate: `0 ${el.offsetHeight + RISE_PX}px`, opacity: 0, ...from }, { translate: "0 0", opacity: 1, ...to }], JOIN_MS, { curve: "message" });
  if (motion) playDrawnFrames(motion, JOIN_MS);
  return motion;
}

/** Shrinks a box that was `before` high as smoothly as a row joins, since sending a message does both at once. */
export function shrink(el: HTMLElement, before: number): Animation | undefined {
  const motion = move(el, [{ height: `${before}px` }, { height: `${el.offsetHeight}px` }], JOIN_MS, { curve: "message" });
  if (motion) playDrawnFrames(motion, JOIN_MS);
  return motion;
}

export function useJoining<T extends HTMLElement>(joining: boolean, corner?: string, anchor?: Ref<HTMLElement>) {
  const row = useRef<T>(null);
  useImperativeHandle(anchor, () => row.current!, []);
  useLayoutEffect(() => {
    if (!joining || !row.current) return;
    const motion = join(row.current, corner);
    return () => motion?.cancel();
  }, []);
  return row;
}

/** A row of a conversation that glides in when it comes while the conversation is on screen. */
export function Joining({ joining, className, children }: { readonly joining: boolean; readonly className?: string; readonly children: ReactNode }) {
  return <div ref={useJoining<HTMLDivElement>(joining)} className={className}>{children}</div>;
}
