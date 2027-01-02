import { type CSSProperties, memo, type ReactNode, useLayoutEffect, useMemo, useRef } from "react";
import { lookShade, lookTint } from "./botLook";
import { GROUND, lookGround } from "./lookGround";
import { cx } from "./ui/cx";
import { move } from "./ui/motion";
import { LANDED } from "./ui/stoneActor";

const RIPPLE_MS = 1100;
const TWINKLE: Keyframe[] = [{ scale: "1", rotate: "0deg" }, { scale: "1.9", rotate: "45deg", offset: 0.4 }, { scale: "1", rotate: "90deg" }];

/** The stone or gem of a bot from close by, under what its card says. */
const LookGround = memo(function LookGround({ seed }: { readonly seed: string }) {
  const ground = useRef<HTMLDivElement>(null);
  const { marks, edges, glare, sparkles } = useMemo(() => lookGround(seed), [seed]);

  useLayoutEffect(() => {
    const el = ground.current!;
    const card = el.parentElement!;
    const listening = new AbortController();
    const { signal } = listening;

    const ripple = (from: Element, force: number) => {
      const box = el.getBoundingClientRect();
      const source = from.getBoundingClientRect();
      const x = source.left + source.width / 2 - box.left;
      const y = source.bottom - box.top;
      const reach = Math.hypot(Math.max(x, box.width - x), box.height) + 140;
      el.style.setProperty("--from-x", `${x}px`);
      el.style.setProperty("--from-y", `${y}px`);
      move(el, [{ "--ring": "0px", "--ring-glow": force }, { "--ring": `${reach}px`, "--ring-glow": force * 0.6 }], RIPPLE_MS, { easing: "cubic-bezier(.2,.5,.5,1)" });
      for (const sparkle of el.querySelectorAll(".look-sparkle")) {
        const delay = (Math.abs(sparkle.getBoundingClientRect().left - source.left) / reach) * RIPPLE_MS * 0.7;
        move(sparkle, TWINKLE, 640, { curve: "in-out", delay });
      }
    };

    card.addEventListener("pointermove", ({ pointerType, clientX, clientY }) => {
      if (pointerType !== "mouse") return;
      const box = el.getBoundingClientRect();
      el.style.setProperty("--light-x", `${clientX - box.left}px`);
      el.style.setProperty("--light-y", `${clientY - box.top}px`);
      el.dataset.lit = "";
    }, { signal, passive: true });
    card.addEventListener("pointerleave", () => delete el.dataset.lit, { signal });
    card.addEventListener(LANDED, (event) => ripple(event.target as Element, 0.5 + (event as CustomEvent<number>).detail * 0.5), { signal });
    const stone = card.querySelector("[data-stone]");
    const shown = window.setTimeout(() => stone && ripple(stone, 0.8), 280);
    return () => {
      window.clearTimeout(shown);
      listening.abort();
    };
  }, [seed]);

  const drawn = (shade: "calm" | "vivid") => (
    <svg viewBox={`0 0 ${GROUND.width} ${GROUND.height}`} preserveAspectRatio="xMaxYMid slice">
      {marks.map(({ path, width, [shade]: color }, i) => <path key={i} d={path} fill={width ? "none" : color} stroke={width ? color : "none"} strokeWidth={width} strokeLinecap="round" />)}
    </svg>
  );

  return (
    <div ref={ground} aria-hidden="true" className="look-ground">
      {drawn("calm")}
      <div className="look-lit">{drawn("vivid")}</div>
      {(edges || glare) && (
        <svg viewBox={`0 0 ${GROUND.width} ${GROUND.height}`} preserveAspectRatio="xMaxYMid slice">
          <path d={edges} fill="none" stroke="white" strokeWidth=".8" opacity=".75" />
          <path d={glare} fill="white" opacity=".34" />
          {sparkles.map((path) => <path key={path} className="look-sparkle" d={path} fill="white" />)}
        </svg>
      )}
    </div>
  );
});

/** The card that says who a bot is. Without a `seed`, as for a bot with a picture, its ground is plain. */
export function LookCard({ seed, className, children }: { readonly seed: string | null; readonly className?: string; readonly children: ReactNode }) {
  const colors = seed === null ? undefined : { background: lookTint(seed), "--color-hover": lookShade(seed, 0.11), "--color-chosen": lookShade(seed, 0.16) } as CSSProperties;
  return (
    <div style={colors} className={cx("relative isolate", className)}>
      {seed !== null && <LookGround seed={seed} />}
      <div className="relative">{children}</div>
    </div>
  );
}
