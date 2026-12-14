// The chat a tapped notification opens, kept by the service worker until the app takes it: iOS may resume a suspended
// app without delivering the worker's message, or start it afresh at "/".
const CACHE = "intent";
const KEY = "/open";
const FRESH_MS = 60_000;

export async function takeOpenIntent(): Promise<string | null> {
  if (!("caches" in window)) return null;
  try {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(KEY);
    if (!hit) return null;
    await cache.delete(KEY);
    const { url, at } = (await hit.json()) as { url?: unknown; at?: unknown };
    return typeof url === "string" && url.startsWith("/bots/") && typeof at === "number" && Date.now() - at < FRESH_MS ? url : null;
  } catch {
    return null;
  }
}
