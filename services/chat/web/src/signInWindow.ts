export const INVITE = "invite";
export const SIGNED_IN = "bucky-signed-in";
export const WINDOW_SIGN_IN = "/?signin=window";

/** Google refuses to sign in inside a frame (a review tool's preview), so a framed page signs in in a window of its own. */
export function framed(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

/** Called once signed in: a window opened to sign a framed page in tells that page, then closes. */
export function finishWindowSignIn() {
  const query = new URLSearchParams(location.search);
  if (query.get("signin") !== "window") return;
  query.delete("signin");
  history.replaceState(null, "", `${location.pathname}${query.size ? `?${query}` : ""}`);
  new BroadcastChannel(SIGNED_IN).postMessage("signed-in");
  window.close();
}
