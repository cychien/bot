import { type CSSProperties, memo, useEffect, useId, useLayoutEffect, useRef } from "react";
import { stoneDesign } from "../stoneDesign";
import type { StoneLife } from "../stoneLife";
import { keepAwake } from "./blink";
import { move } from "./motion";
import { hop, SWAY } from "./stoneMoves";

type StoneVariant = "icon" | "illustration";

function StoneEyes({ spacing, y = 53, scale = 1 }: { spacing: number; y?: number; scale?: number }) {
  return [-spacing, spacing].map((x) => (
    <g key={x} transform={`translate(${50 + x} ${y}) scale(${scale})`}>
      <g className="stone-lid">
        <ellipse rx="2.55" ry="4" fill="#1c161a" />
        <circle cx="-.18" cy="-1.75" r=".84" fill="white" />
      </g>
      <path className="stone-shut" d="M-3.2-.6Q0 2.4 3.2-.6" fill="none" stroke="#1c161a" strokeWidth="1.5" strokeLinecap="round" />
      <path className="stone-glad" d="M-3.4 1.4Q0-3.6 3.4 1.4" fill="none" stroke="#1c161a" strokeWidth="1.5" strokeLinecap="round" />
    </g>
  ));
}

export function GhostRiverStone() {
  const shade = useId();
  return (
    <svg viewBox="0 0 100 100" width="100%" height="100%" className="block" aria-hidden="true">
      <defs>
        <radialGradient id={shade} cx="42%" cy="26%" r="77%">
          <stop stopColor="#fafaff" />
          <stop offset=".57" stopColor="#d1cef6" />
          <stop offset="1" stopColor="#9994d8" />
        </radialGradient>
      </defs>
      <ellipse cx="50" cy="87" rx="23" ry="3.5" fill="#7568bc" opacity=".16" />
      <path
        d="M15 67C19 56 13 40 25 26C36 12 64 11 76 26C87 40 80 52 86 67C90 78 80 81 72 75Q64 67 58 76Q49 88 40 76Q34 67 26 75C18 81 11 77 15 67Z"
        fill={`url(#${shade})`}
        stroke="#918ac9"
        strokeWidth="3"
      />
      <path d="M22 49Q25 28 49 20M63 67Q74 62 79 51" fill="none" stroke="white" strokeLinecap="round" strokeWidth="5" opacity=".73" />
      <StoneEyes spacing={12} y={48} scale={1.55} />
    </svg>
  );
}

export interface StoneProps {
  readonly seed: string;
  readonly variant: StoneVariant;
  readonly life?: StoneLife | undefined;
  /** The id of the newest thing it has for the owner: it hops at each newer one. */
  readonly news?: number | undefined;
}

const GLAD_MS = 1100;

export const RiverStone = memo(function RiverStone({ seed = "", variant, life, news }: StoneProps) {
  const id = useId();
  const svg = useRef<SVGSVGElement>(null);
  const body = useRef<SVGGElement>(null);
  const was = useRef(life);
  const told = useRef(news ?? 0);
  const stone = stoneDesign(seed);
  const { width, height } = stone;

  useLayoutEffect(() => {
    const el = body.current!;
    if (was.current === "making" && life === "awake") move(el, hop(7), 520, { easing: "linear" });
    was.current = life;
    if (life !== "making") return;
    const sway = move(el, SWAY, 2400, { easing: "linear", iterations: Infinity });
    return () => {
      const { rotate } = getComputedStyle(el);
      sway?.cancel();
      move(el, [{ rotate }, { rotate: "0deg" }], 160);
    };
  }, [life]);

  useEffect(() => (life === "awake" ? keepAwake(svg.current!) : undefined), [life]);

  useEffect(() => {
    if (news === undefined || news <= told.current) return;
    told.current = news;
    if (!move(body.current!, hop(9), 560, { easing: "linear" })) return;
    const face = svg.current!;
    face.dataset.eyes = "glad";
    const timer = window.setTimeout(() => delete face.dataset.eyes, GLAD_MS);
    return () => {
      window.clearTimeout(timer);
      delete face.dataset.eyes;
    };
  }, [news]);

  return (
    <svg
      ref={svg}
      data-stone
      data-eyes={life === "making" ? "shut" : undefined}
      viewBox={`${50 - width / 2} ${53 - height / 2} ${width} ${height}`}
      width={variant === "illustration" ? width * 0.72 : "100%"}
      height={variant === "illustration" ? height * 0.72 : "100%"}
      className="block min-h-0 min-w-0 overflow-visible"
      aria-hidden="true"
    >
      <defs>
        <clipPath id={`${id}-stone`}><path d={stone.path} /></clipPath>
        <radialGradient id={`${id}-shade`} cx="50%" cy="32%" r="69%">
          <stop stopColor={stone.highlight} />
          <stop offset=".58" stopColor={stone.body} />
          <stop offset="1" stopColor={stone.shadow} />
        </radialGradient>
      </defs>
      <g ref={body} className="stone-body" style={{ transformOrigin: `50px ${53 + height / 2}px` }}>
        <g transform="translate(50 53)" clipPath={`url(#${id}-stone)`}>
          <rect data-face x={-width / 2} y={-height / 2} width={width} height={height} fill={`url(#${id}-shade)`} />
          <g transform={`rotate(${stone.angle})`} opacity={stone.opacity} strokeLinecap="round">
            {stone.markings.map((band, i) => {
              const color = band.dark ? stone.accent : stone.quartz;
              return <path key={i} d={band.path} fill={band.width ? "none" : color} stroke={band.width ? color : "none"} strokeWidth={band.width} />;
            })}
          </g>
          <path d={stone.specks} stroke="white" strokeLinecap="round" opacity=".13" />
        </g>
        <g className="stone-gaze" style={{ "--room-left": `${-stone.gaze.left}px`, "--room-right": `${stone.gaze.right}px` } as CSSProperties}><StoneEyes spacing={stone.spacing} /></g>
      </g>
    </svg>
  );
});
