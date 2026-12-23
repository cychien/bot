import { useEffect, useState } from "react";
import type { MacApp, MacState } from "../../src/macapp";

declare global {
  interface Window {
    /** Only where this page is in the window of the Bucky app for the Mac. */
    readonly bucky?: MacApp;
  }
}

export const macApp = window.bucky;

/** What the app says of this computer, or null outside the app. */
export function useMacState(): MacState | null {
  const [state, setState] = useState<MacState | null>(null);
  useEffect(() => {
    if (!macApp) return;
    void macApp.state().then(setState);
    return macApp.onState(setState);
  }, []);
  return state;
}
