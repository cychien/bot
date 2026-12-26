import { flushSync } from "react-dom";
import { isNarrow } from "./ui/media";

/** Each history entry keeps how many of the app's own pages lie beneath it: what Back can return to. */
const depthIn = (state: unknown) => Number((state as { depth?: number } | null)?.depth ?? 0);
let depth = depthIn(history.state);

export const pagesBeneath = () => depth;

export function visit(path: string, replace = false): void {
  if (!replace) depth++;
  history[replace ? "replaceState" : "pushState"]({ depth }, "", path);
}

/** Puts `parent` beneath a page that the app was opened on, so that Back and its swipe lead there. */
export function layBeneath(parent: string): void {
  const path = location.pathname + location.search;
  visit(parent, true);
  visit(path);
}

let leavingFor: string | null = null;

/** Leaves every page above the first, which becomes `path`. */
export function leaveFor(path: string, read: () => void): void {
  if (depth > 0) {
    leavingFor = path;
    return history.go(-depth);
  }
  visit(path, true);
  slide("out", read);
}

export function onReturn(read: () => void): () => void {
  const popped = (event: PopStateEvent) => {
    const from = depth;
    depth = depthIn(event.state);
    if (leavingFor) visit(leavingFor, true);
    leavingFor = null;
    if (event.hasUAVisualTransition) read();
    else slide(depth < from ? "out" : "in", read);
  };
  window.addEventListener("popstate", popped);
  return () => window.removeEventListener("popstate", popped);
}

/** On a phone a page slides in over the one it was opened from, and out again on the way back. */
export function slide(way: "in" | "out", change: () => void): void {
  if (!isNarrow() || typeof ViewTransition === "undefined" || !("types" in ViewTransition.prototype)) return change();
  document.startViewTransition({ update: () => flushSync(change), types: [`slide-${way}`] });
}
