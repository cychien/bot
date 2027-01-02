import { type CSSProperties, memo, useId, useLayoutEffect, useRef } from "react";
import { isGem } from "../botLook";
import { gemDesign } from "../gemDesign";
import { stoneDesign } from "../stoneDesign";
import type { StoneLife } from "../stoneLife";
import { LivelyStone } from "./livelyStone";
import { StoneActor } from "./stoneActor";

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
  /** It stands on the ground, and watches and plays with the owner. For a stone that is looked at, not one in a list. */
  readonly lively?: boolean;
}

function StoneBody({ stone }: { readonly stone: ReturnType<typeof stoneDesign> }) {
  const id = useId();
  const { width, height } = stone;
  return (
    <>
      <clipPath id={`${id}-stone`}><path d={stone.path} /></clipPath>
      <radialGradient id={`${id}-shade`} cx="50%" cy="32%" r="69%">
        <stop stopColor={stone.highlight} />
        <stop offset=".58" stopColor={stone.body} />
        <stop offset="1" stopColor={stone.shadow} />
      </radialGradient>
      <g clipPath={`url(#${id}-stone)`}>
        <rect data-face x={-width / 2} y={-height / 2} width={width} height={height} fill={`url(#${id}-shade)`} />
        <g transform={`rotate(${stone.angle})`} opacity={stone.opacity} strokeLinecap="round">
          {stone.markings.map((band, i) => {
            const color = band.dark ? stone.accent : stone.quartz;
            return <path key={i} d={band.path} fill={band.width ? "none" : color} stroke={band.width ? color : "none"} strokeWidth={band.width} />;
          })}
        </g>
        <path d={stone.specks} stroke="white" strokeLinecap="round" opacity=".13" />
      </g>
    </>
  );
}

function GemBody({ gem }: { readonly gem: ReturnType<typeof gemDesign> }) {
  const id = useId();
  const { width, height } = gem;
  return (
    <>
      <clipPath id={`${id}-gem`}><path d={gem.path} /></clipPath>
      <clipPath id={`${id}-table`}><path d={gem.table} /></clipPath>
      <linearGradient id={`${id}-shade`} x1=".2" y1="0" x2=".75" y2="1">
        <stop stopColor={gem.highlight} />
        <stop offset=".7" stopColor={gem.body} />
      </linearGradient>
      <g clipPath={`url(#${id}-gem)`}>
        <rect data-face x={-width / 2} y={-height / 2} width={width} height={height} fill={gem.body} />
        {gem.facets.map(({ path, color }, i) => <path key={i} d={path} fill={color} />)}
        <path d={gem.table} fill={`url(#${id}-shade)`} />
        <path d={gem.glare} clipPath={`url(#${id}-table)`} fill="white" opacity=".26" />
        <path d={gem.edges} fill="none" stroke={gem.edge} strokeWidth=".7" strokeLinejoin="round" opacity=".5" />
        <path className="gem-glint" d={`M${-width * 0.06} ${-height / 2}h${width * 0.24}l${-width * 0.24} ${height}h${-width * 0.24}Z`} fill="white" opacity="0" />
      </g>
      <path className="gem-sparkle" d={gem.sparkle} fill="white" />
    </>
  );
}

/** A bot's generated face: a river stone, or a gem. */
export const RiverStone = memo(function RiverStone({ seed = "", variant, life, news, lively = false }: StoneProps) {
  const svg = useRef<SVGSVGElement>(null);
  const actor = useRef<StoneActor>(null);
  const acted = useRef<StoneActor>(null);
  const told = useRef(news ?? 0);
  const gem = isGem(seed) ? gemDesign(seed) : null;
  const stone = gem ? null : stoneDesign(seed);
  const { width, height, gaze, spacing } = (gem ?? stone)!;
  const foot = 53 + height / 2;

  useLayoutEffect(() => {
    const now = lively ? new LivelyStone(svg.current!) : new StoneActor(svg.current!);
    actor.current = now;
    return () => now.stop();
  }, [lively]);

  useLayoutEffect(() => {
    actor.current!.become(life, acted.current !== actor.current);
    acted.current = actor.current;
  }, [life, lively]);

  useLayoutEffect(() => {
    if (news === undefined || news <= told.current) return;
    told.current = news;
    actor.current!.cheer();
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
      {lively && <ellipse className="stone-shadow" cx="50" cy={foot} rx={width * 0.36} ry="3.4" fill={(gem ?? stone)!.cast} />}
      <g className="stone-lean" style={{ transformOrigin: `50px ${foot}px` }}>
        <g className="stone-body" style={{ transformOrigin: `50px ${foot}px` }}>
          <g className="stone-spin" style={{ transformOrigin: "50px 53px" }}>
            <g transform="translate(50 53)">{gem ? <GemBody gem={gem} /> : <StoneBody stone={stone!} />}</g>
            <g className="stone-lag">
              <g className="stone-gaze" style={{ "--room-left": `${-gaze.left}px`, "--room-right": `${gaze.right}px` } as CSSProperties}><StoneEyes spacing={spacing} y={53 + (gem?.eyes ?? 0)} /></g>
            </g>
          </g>
        </g>
      </g>
    </svg>
  );
});
