/* WashSMART service worker — offline fallback + static-asset cache.
 * Served from /sw.js (see next.config.ts headers: never cached by the browser).
 *
 * Audit 2026-12-24 (item 5): navigations are NEVER cached. The old
 * worker cached every navigation response — partner earnings, admin
 * and dashboard pages included — and served them offline after
 * logout on a shared phone. Only an explicit public shell is
 * precached, and the cache version bump purges every old cache on
 * activate. Authenticated areas (/app, /partner, /agent, /admin)
 * always go to the network; offline they get the offline page. */

const CACHE = "washsmart-shell-v5";
const SHELL = ["/offline", "/manifest.json", "/brand/washsmart-mark.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // Navigations: network only, never cached (see header). Offline
  // falls back to the precached offline page — never to a stored
  // copy of an authenticated page.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(() => caches.match("/offline"))
    );
    return;
  }

  // Static assets: cache first, then network. Public artwork only —
  // no API, no page HTML, nothing user-specific.
  if (
    url.origin === self.location.origin &&
    (url.pathname.startsWith("/_next/static/") ||
      url.pathname.startsWith("/icons/") ||
      url.pathname.startsWith("/brand/") ||
      url.pathname.startsWith("/images/"))
  ) {
    event.respondWith(
      caches.match(request).then(
        (hit) =>
          hit ||
          fetch(request).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(CACHE).then((cache) => cache.put(request, copy));
            }
            return res;
          })
      )
    );
  }
});
