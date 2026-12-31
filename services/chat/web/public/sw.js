// The app shell works offline: pages and built assets come from the cache when the network is gone. The API never does.
const SHELL = "shell-v3";
const INTENT = "intent";

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(SHELL).then((cache) => cache.addAll(["/", "/manifest.webmanifest", "/icon-192.png"])));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== INTENT).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/v1/")) return;
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(caches.match(event.request).then((hit) => (hit && !isPage(hit) ? hit : fetch(event.request).then((r) => (isPage(r) ? r : keep(event.request, r))))));
    return;
  }
  event.respondWith(fetch(event.request).then((r) => keep(event.request, r)).catch(() => caches.match(event.request).then((hit) => hit || caches.match("/"))));
});

// While a release spreads, a server can answer with the page for a script that it does not have yet.
function isPage(response) {
  return Boolean(response.headers.get("content-type")?.startsWith("text/html"));
}

function keep(request, response) {
  if (response.ok) {
    const copy = response.clone();
    caches.open(SHELL).then((cache) => cache.put(request, copy));
  }
  return response;
}

self.addEventListener("push", (event) => {
  const message = event.data ? event.data.json() : null;
  if (!message) return;
  event.waitUntil(self.registration.showNotification(message.title, { body: message.body, tag: message.tag || message.url, renotify: Boolean(message.tag), data: { url: message.url }, icon: "/icon-192.png", badge: "/icon-192.png" }));
});

// The chat to open is kept for the app first (src/intent.ts), because iOS may drop the message to a suspended app or
// start it at "/".
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url || "/";
  event.waitUntil(
    caches
      .open(INTENT)
      .then((cache) => cache.put("/open", new Response(JSON.stringify({ url, at: Date.now() }))))
      .then(() => self.clients.matchAll({ type: "window", includeUncontrolled: true }))
      .then((windows) => {
        const open = windows.find((w) => new URL(w.url).origin === location.origin);
        if (!open) return self.clients.openWindow(url);
        open.postMessage({ open: url });
        return open.focus().catch(() => undefined);
      }),
  );
});
