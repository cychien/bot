import { useEffect, useMemo, useState } from "react";
import type { MacApp, MacState } from "../../src/macapp";

declare global {
  interface Window {
    /** Only where this page is in the window of the Bucky app for the Mac. */
    readonly bucky?: MacApp;
  }
}

export const macApp = window.bucky;

function follow(heard: (state: MacState) => void): (() => void) | undefined {
  void macApp?.state().then(heard);
  return macApp?.onState(heard);
}

/** What the app says of this computer, or null outside the app. */
export function useMacState(): MacState | null {
  const [state, setState] = useState<MacState | null>(null);
  useEffect(() => follow(setState), []);
  return state;
}

/** Shows the Chrome that a bot has on this computer. Null where it has none, undefined until that is known. */
export function useBotsChrome(bot: string): (() => void) | null | undefined {
  const [here, setHere] = useState(macApp ? undefined : false);
  useEffect(() => follow(({ chrome }) => setHere(chrome?.bots.some(({ id }) => id === bot) ?? false)), [bot]);
  return useMemo(() => (here ? () => void macApp?.showChrome?.(bot) : here === undefined ? undefined : null), [here, bot]);
}
