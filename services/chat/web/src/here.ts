import { useSyncExternalStore } from "react";

/** Someone who touched nothing for this long may have left the page on and turned to something else. */
export const IDLE_MS = 60_000;

let usedAt = Date.now();
let pointer = "";

export function isHere(): boolean {
  return document.visibilityState === "visible" && document.hasFocus() && Date.now() - usedAt < IDLE_MS;
}

export function watchHere(changed: () => void): () => void {
  let idle: ReturnType<typeof setTimeout> | undefined;
  const wait = () => {
    clearTimeout(idle);
    idle = setTimeout(() => (isHere() ? wait() : changed()), Math.max(0, usedAt + IDLE_MS - Date.now()));
  };
  const used = () => {
    const was = isHere();
    usedAt = Date.now();
    if (was) return;
    wait();
    changed();
  };
  // A browser reports a pointer that lies still when what is under it moves, as a reply being written does.
  const moved = ({ screenX, screenY }: PointerEvent) => {
    const at = `${screenX},${screenY}`;
    if (at === pointer) return;
    pointer = at;
    used();
  };
  const turned = () => (document.visibilityState === "visible" && document.hasFocus() ? used() : changed());
  const quiet = { capture: true, passive: true };
  window.addEventListener("pointermove", moved, quiet);
  for (const input of ["pointerdown", "keydown", "wheel"]) window.addEventListener(input, used, quiet);
  for (const turn of ["focus", "blur"]) window.addEventListener(turn, turned);
  document.addEventListener("visibilitychange", turned);
  wait();
  return () => {
    clearTimeout(idle);
    window.removeEventListener("pointermove", moved, quiet);
    for (const input of ["pointerdown", "keydown", "wheel"]) window.removeEventListener(input, used, quiet);
    for (const turn of ["focus", "blur"]) window.removeEventListener(turn, turned);
    document.removeEventListener("visibilitychange", turned);
  };
}

/** Whether the owner uses this page now: it is in front, and they touched it a moment ago. */
export function useHere(): boolean {
  return useSyncExternalStore(watchHere, isHere);
}
