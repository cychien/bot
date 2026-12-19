import { memo, useId } from "react";
import { stoneDesign } from "../stoneDesign";

export type StoneVariant = "avatar" | "icon" | "illustration";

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
      style={framed ? { backgroundColor: stone.background, borderRadius: "28%", boxShadow: "inset 0 0 0 1px rgb(28 25 23 / 0.08)" } : undefined}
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
      {[-stone.spacing, stone.spacing].map((x) => (
        <g key={x} transform={`translate(${50 + x} 53)`}>
          <ellipse rx="2.55" ry="4" fill="#1c161a" />
          <circle cx="-.18" cy="-1.75" r=".84" fill="white" />
        </g>
      ))}
    </svg>
  );
});
