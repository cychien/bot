import { ArrowUp02Icon } from "@hugeicons/core-free-icons";
import { type MouseEvent, type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ASKS_MS, stopTap } from "./stopTaps";
import { cx } from "./ui/cx";
import { Icon } from "./ui/icon";
import { isTouch } from "./ui/media";

const ROUND = "m-0 grid size-7 shrink-0 cursor-pointer grid-cols-[minmax(0,1fr)] place-items-center rounded-full border-0 p-0 font-sans text-14 font-medium whitespace-nowrap outline-none transition-[background-color,color,scale,width] duration-160 pointer-coarse:size-9 focus-visible:shadow-focus disabled:cursor-default";
const ASKING = "bg-bad text-white hover:bg-bad pointer-coarse:w-17";

/** Stop with a finger takes two taps: the first only asks, and the question goes away by itself. */
function useStop(shown: boolean, onStop: () => void): { button: RefObject<HTMLButtonElement | null>; asking: boolean; press: (event: MouseEvent) => void } {
  const button = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState(false);
  const changedAt = useRef(0);
  if (asking && !shown) setAsking(false);
  useLayoutEffect(() => {
    changedAt.current = performance.now();
  }, [shown, asking]);
  useEffect(() => {
    if (!asking) return;
    const leave = () => setAsking(false);
    const elsewhere = (event: PointerEvent) => !button.current?.contains(event.target as Node) && leave();
    const timer = window.setTimeout(leave, ASKS_MS);
    document.addEventListener("pointerdown", elsewhere);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerdown", elsewhere);
    };
  }, [asking]);
  const press = (event: MouseEvent) => {
    const does = isTouch() ? stopTap(asking, event.timeStamp - changedAt.current) : "stop";
    if (does === "ignore") return;
    setAsking(does === "ask");
    if (does === "stop") onStop();
  };
  return { button, asking, press };
}

function Face({ shown, children }: { shown: boolean; children: ReactNode }) {
  return <span aria-hidden="true" className={cx("grid place-items-center transition-[opacity,scale,filter] duration-160 [grid-area:1/1] motion-reduce:transition-opacity", !shown && "scale-60 opacity-0 blur-[2px]")}>{children}</span>;
}

const StopFaces = ({ shown, asking }: { shown: boolean; asking: boolean }) => (
  <>
    <Face shown={shown && !asking}><span className="block size-2.5 rounded-[2px] bg-current pointer-coarse:size-3" /></Face>
    <Face shown={shown && asking}>Stop?</Face>
  </>
);

const stopLabel = (asking: boolean) => (asking ? "Stop? Tap again to confirm" : "Stop");

/** The keyboard stays open, or the button would move away from the finger that is about to tap it again. */
const keepFocus = (event: MouseEvent) => event.preventDefault();

export function StopButton({ onStop, disabled }: { onStop: () => void; disabled: boolean }) {
  const { button, asking, press } = useStop(!disabled, onStop);
  return (
    <button ref={button} type="button" onMouseDown={keepFocus} onClick={press} disabled={disabled} aria-label={stopLabel(asking)} title="Stop" className={cx(ROUND, "animate-fade-in pointer-coarse:mr-1.5", asking ? ASKING : "bg-hover text-ink hover:bg-chosen disabled:opacity-45 disabled:hover:bg-hover")}>
      <StopFaces shown asking={asking} />
    </button>
  );
}

export function SendButton({ stops, onStop, disabled, dimmed }: { stops: boolean; onStop: () => void; disabled: boolean; dimmed: boolean }) {
  const { button, asking, press } = useStop(stops && !disabled, onStop);
  return (
    <button
      ref={button}
      type={stops ? "button" : "submit"}
      onMouseDown={stops ? keepFocus : undefined}
      onClick={stops ? press : undefined}
      aria-label={stops ? stopLabel(asking) : "Send"}
      title={stops ? "Stop" : "Send"}
      disabled={disabled}
      className={cx(ROUND, "active:scale-94", asking ? ASKING : "bg-ink text-white hover:bg-ink/88", dimmed && "disabled:bg-chosen disabled:text-ink-3")}
    >
      <Face shown={!stops}><Icon icon={ArrowUp02Icon} size={19} strokeWidth={2} className="pointer-coarse:size-5.5" /></Face>
      <StopFaces shown={stops} asking={asking} />
    </button>
  );
}
