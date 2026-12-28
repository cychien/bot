import { useEffect, useState } from "react";

const NARROW = "(max-width: 767px)";

export const isNarrow = () => window.matchMedia(NARROW).matches;

export const isTouch = () => typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;

export const isIPhone = () => /iPhone/.test(navigator.userAgent);

/** Whether this is an app on the home screen of an iPhone or an iPad. */
export const isHomeScreenApp = () => (navigator as { standalone?: boolean }).standalone === true;

/** Whether the screen shows one column at a time. */
export function useNarrow(): boolean {
  return useMedia(NARROW);
}

export function useMedia(media: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(media).matches);
  useEffect(() => {
    const query = window.matchMedia(media);
    const change = () => setMatches(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, [media]);
  return matches;
}
