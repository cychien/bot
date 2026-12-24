import { type AbilityReturn, connectionReturn, RETURN_KEY } from "./abilitySettings";
import { type Attempt, type Authorization, matchesReturn } from "./connectionState";
import { macApp } from "./macApp";

const TAB_KEY = "connection-tab";
const LIFETIME = 30 * 60_000;

export function finishConnectionTab(mount: () => void) {
  const saved = sessionStorage.getItem(TAB_KEY);
  if (!saved) return mount();
  sessionStorage.removeItem(TAB_KEY);
  let attempt: Attempt;
  try {
    attempt = JSON.parse(saved);
    if (!matchesReturn(attempt, new URL(location.href))) return mount();
  } catch {
    return mount();
  }
  const channel = new BroadcastChannel(attempt.channel);
  const fallback = window.setTimeout(() => {
    channel.close();
    mount();
  }, 1500);
  channel.onmessage = ({ data }) => {
    if (data !== "received") return;
    clearTimeout(fallback);
    channel.close();
    window.close();
  };
  channel.postMessage(location.href);
}

/** The Mac app has no tabs, so the owner authorizes in their own browser. They are done once they are back here. */
async function authorizeOutside(request: Authorization, signal: AbortSignal): Promise<null> {
  window.open(await request.url(), "_blank", "noopener");
  return new Promise((resolve, reject) => {
    const over = new AbortController();
    const settle = (settled: () => void) => () => {
      over.abort();
      settled();
    };
    window.addEventListener("blur", () => window.addEventListener("focus", settle(() => resolve(null)), over), over);
    signal.addEventListener("abort", settle(() => reject(new DOMException("Authorization cancelled", "AbortError"))), over);
  });
}

export function authorizeInTab(bot: string, request: Authorization, signal: AbortSignal, resume?: AbilityReturn): Promise<string | null> {
  if (macApp) return authorizeOutside(request, signal);
  const tab = window.open("about:blank", "_blank");
  if (!tab) throw new Error("Allow pop-ups for this site, then try again. Your settings are still here.");
  tab.opener = null;
  const attempt = { bot, provider: request.provider, expires: Date.now() + LIFETIME, channel: "connection:" + crypto.randomUUID() };
  const channel = new BroadcastChannel(attempt.channel);

  return new Promise<string | null>((resolve, reject) => {
    function stop() {
      clearInterval(timer);
      signal.removeEventListener("abort", cancel);
      channel.close();
    }
    function cancel() {
      stop();
      reject(new DOMException("Authorization cancelled", "AbortError"));
    }
    function receive(url: URL) {
      if (url.origin !== location.origin || !matchesReturn(attempt, url)) return;
      channel.postMessage("received");
      stop();
      resolve(request.provider ? url.searchParams.get(request.provider) : null);
    }
    let reachedProvider = false;
    const timer = window.setInterval(() => {
      if (Date.now() >= attempt.expires) {
        stop();
        reject(new Error("Authorization expired. Please try again."));
      } else if (tab.closed) {
        // An isolated tab reports closed as soon as it navigates, before consent.
        if (reachedProvider && document.hasFocus()) cancel();
      } else {
        try {
          const url = new URL(tab.location.href);
          if (url.origin === location.origin && matchesReturn(attempt, url)) {
            receive(url);
            tab.close();
          }
        } catch {
          reachedProvider = true;
        }
      }
    }, 600);
    signal.addEventListener("abort", cancel);
    channel.onmessage = ({ data }) => receive(new URL(data));
    void (async () => {
      tab.sessionStorage.setItem(TAB_KEY, JSON.stringify(attempt));
      if (resume) tab.sessionStorage.setItem(RETURN_KEY, connectionReturn(bot, request.provider, resume));
      const url = await request.url();
      if (tab.closed) return cancel();
      if (!signal.aborted) tab.location.replace(url);
      else tab.close();
    })().catch((error) => {
      stop();
      tab.close();
      reject(error);
    });
  });
}
