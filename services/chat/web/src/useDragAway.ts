import { type PointerEvent, type RefObject, useRef } from "react";
import type { PreviewMotion } from "./previewMotion";

const DECIDES_PX = 8;
const AWAY_PX = 90;
const STEP_PX = 60;
const FLICK_PX_MS = 0.5;
/** How far a finger goes until nothing but the file is left to see. */
const CLEAR_PX = 320;

interface Drag {
  readonly x: number;
  readonly y: number;
  way: "down" | "across" | null;
  last: { at: number; x: number; y: number };
  speed: { x: number; y: number };
}

/** Lets a finger pull the preview down to put it back, and across to go to the next file. */
export function useDragAway(dialog: RefObject<HTMLDialogElement | null>, motion: PreviewMotion, { onAway, onStep }: { onAway: () => void; onStep: (way: number) => void }) {
  const drag = useRef<Drag | null>(null);

  function end(kept: boolean) {
    const ended = drag.current;
    drag.current = null;
    if (!ended?.way) return;
    const el = dialog.current!;
    delete el.dataset.dragging;
    const by = { x: ended.last.x - ended.x, y: ended.last.y - ended.y };
    if (!kept && ended.way === "down" && (by.y > AWAY_PX || (by.y > 0 && ended.speed.y > FLICK_PX_MS))) return onAway();
    el.style.removeProperty("--shown");
    motion.release();
    if (!kept && ended.way === "across" && (Math.abs(by.x) > STEP_PX || Math.abs(ended.speed.x) > FLICK_PX_MS)) onStep(by.x < 0 ? 1 : -1);
  }

  return {
    onPointerDown(event: PointerEvent) {
      const target = event.target as Element;
      if (event.pointerType === "mouse" || !event.isPrimary || !target.closest("[data-drag]") || target.closest("button, a")) return;
      drag.current = { x: event.clientX, y: event.clientY, way: null, last: { at: event.timeStamp, x: event.clientX, y: event.clientY }, speed: { x: 0, y: 0 } };
    },
    onPointerMove({ isPrimary, clientX, clientY, timeStamp }: PointerEvent) {
      const now = drag.current;
      if (!now || !isPrimary) return;
      const [x, y] = [clientX - now.x, clientY - now.y];
      const el = dialog.current!;
      if (!now.way) {
        if (Math.hypot(x, y) < DECIDES_PX) return;
        now.way = Math.abs(y) > Math.abs(x) ? "down" : "across";
        el.dataset.dragging = "";
      }
      const passed = Math.max(1, timeStamp - now.last.at);
      now.speed = { x: (clientX - now.last.x) / passed, y: (clientY - now.last.y) / passed };
      now.last = { at: timeStamp, x: clientX, y: clientY };
      if (now.way === "across") return motion.drag(x, 0, 1);
      const pulled = Math.max(0, y);
      motion.drag(x, pulled || y / 4, 1 - Math.min(pulled, CLEAR_PX) / CLEAR_PX * 0.2);
      el.style.setProperty("--shown", String(1 - Math.min(1, pulled / CLEAR_PX)));
    },
    onPointerUp: ({ isPrimary }: PointerEvent) => { if (isPrimary) end(false); },
    onPointerCancel: ({ isPrimary }: PointerEvent) => { if (isPrimary) end(true); },
  };
}
