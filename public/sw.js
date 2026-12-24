// Reading Room service worker.
// - Pages: network first; the last good copy is kept so opened articles read offline.
// - Build assets (/_next/static): cache first, they are content-hashed.
// - API calls, server actions and anything non-GET: always network.
// - Push: the morning's 「今朝の N 本」 notifications, one article each (src/lib/push.ts); pressing one
//   opens its article.

const VERSION = "v1";
const SHELL = `shell-${VERSION}`;
const PAGES = `pages-${VERSION}`;
const ASSETS = `assets-${VERSION}`;
const MAX_PAGES = 60;
const SHELL_FILES = ["/offline.html", "/icon-192.png", "/apple-touch-icon.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  const keep = [SHELL, PAGES, ASSETS];
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => !keep.includes(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function trim(cacheName, max) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - max)).map((k) => cache.delete(k)));
}

async function pageFirst(request) {
  try {
    const res = await fetch(request);
    // Login redirects and errors are not worth keeping.
    if (res.ok && !res.redirected && res.type === "basic") {
      const cache = await caches.open(PAGES);
      await cache.put(request, res.clone());
      trim(PAGES, MAX_PAGES);
    }
    return res;
  } catch {
    return (
      (await caches.match(request, { ignoreSearch: false })) ??
      (await caches.match("/offline.html")) ??
      Response.error()
    );
  }
}

async function assetFirst(request) {
  const hit = await caches.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) (await caches.open(ASSETS)).put(request, res.clone());
  return res;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith(pageFirst(request));
  } else if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith(assetFirst(request));
  }
});

// The payload is the JSON src/lib/push.ts sends: title, body, url (the article's) and tag (the day
// and which of its notifications, so that each stays on screen and a repeat of one replaces it).
// The defaults are for a payload that cannot be read: the Board, which has the picks at its top.
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {}
  const title = data.title || "今朝の 5 本";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || "",
      tag: data.tag || "picks",
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data: { url: data.url || "/?from=push" },
    }),
  );
});

// Opens the notification's page in a window of the app that is open, or in a new one.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  let url = new URL((event.notification.data && event.notification.data.url) || "/?from=push", self.location.origin);
  // Only a page of the app.
  if (url.origin !== self.location.origin) url = new URL("/?from=push", self.location.origin);
  url = url.href;
  event.waitUntil(
    (async () => {
      // Only the windows this worker controls can be navigated, and only where the browser has
      // WindowClient.navigate. Without it, or when it fails or gives no window, a new one opens.
      const [open] = await self.clients.matchAll({ type: "window" });
      let shown = null;
      if (open && typeof open.navigate === "function") {
        try {
          shown = await open.navigate(url);
        } catch {
          shown = null;
        }
      }
      return shown ? shown.focus() : self.clients.openWindow(url);
    })(),
  );
});
