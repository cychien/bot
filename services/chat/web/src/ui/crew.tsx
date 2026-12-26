import { useEffect, useRef } from "react";
import { BuckyMark } from "./mark";
import { move } from "./motion";
import { RiverStone } from "./riverStone";
import { hop } from "./stoneMoves";

const LEFT = ["heron", "robin"];
const RIGHT = ["moss", "coral"];

/** Bucky and a few stones, where there is no bot to show yet. */
export function Crew() {
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const hops = [...row.current!.querySelectorAll(".stone-body")].map((stone, i) => move(stone, hop(9), 520, { easing: "linear", delay: 350 + i * 90 }));
    return () => hops.forEach((played) => played?.cancel());
  }, []);
  const stone = (seed: string) => <RiverStone key={seed} seed={seed} variant="illustration" life="awake" />;
  return (
    <div ref={row} aria-hidden="true" className="flex items-end justify-center gap-2.5">
      {LEFT.map(stone)}
      <BuckyMark size={76} className="mx-1" />
      {RIGHT.map(stone)}
    </div>
  );
}
