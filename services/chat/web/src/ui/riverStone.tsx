import { memo, useId } from "react";
import { stoneDesign } from "../stoneDesign";

export type StoneVariant = "avatar" | "icon" | "illustration";

function frame(backgroundColor: string) {
  return { backgroundColor, borderRadius: "28%", boxShadow: "inset 0 0 0 1px rgb(28 25 23 / 0.08)" };
}

function StoneEyes({ spacing, y = 53, scale = 1 }: { spacing: number; y?: number; scale?: number }) {
  return [-spacing, spacing].map((x) => (
    <g key={x} transform={`translate(${50 + x} ${y}) scale(${scale})`}>
      <ellipse rx="2.55" ry="4" fill="#1c161a" />
      <circle cx="-.18" cy="-1.75" r=".84" fill="white" />
    </g>
  ));
}

export function GhostRiverStone() {
  const shade = useId();
  return (
    <svg viewBox="0 0 100 100" width="100%" height="100%" className="block" style={frame("#eeedfa")} aria-hidden="true">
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

export const RiverStone = memo(function RiverStone({ seed = "", variant }: { readonly seed: string; readonly variant: StoneVariant }) {
  const id = useId();
  const stone = stoneDesign(seed);
  const { width, height } = stone;
  const framed = variant === "avatar";

  return (
    <svg
      viewBox={framed ? "0 0 100 100" : `${50 - width / 2} ${53 - height / 2} ${width} ${height}`}
      width={variant === "illustration" ? width * 0.72 : "100%"}
      height={variant === "illustration" ? height * 0.72 : "100%"}
      className="block"
      style={framed ? frame(stone.background) : undefined}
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
      <g transform="translate(50 53)" clipPath={`url(#${id}-stone)`}>
        <rect x={-width / 2} y={-height / 2} width={width} height={height} fill={`url(#${id}-shade)`} />
        <g transform={`rotate(${stone.angle})`} opacity={stone.opacity} strokeLinecap="round">
          {stone.markings.map((band, i) => {
            const color = band.dark ? stone.accent : stone.quartz;
            return <path key={i} d={band.path} fill={band.width ? "none" : color} stroke={band.width ? color : "none"} strokeWidth={band.width} />;
          })}
        </g>
        <path d={stone.specks} stroke="white" strokeLinecap="round" opacity=".13" />
      </g>
      <StoneEyes spacing={stone.spacing} />
    </svg>
  );
});
