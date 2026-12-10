// Service worker - Historical Battlefields of South Africa
// Bump VERSION whenever you publish a new index.html so installed copies show the "updated" bar.
const VERSION = "v1.0.0";
const CACHE = "bh-" + VERSION;

const SHELL = [
  "./", "index.html", "manifest.json", "icon-192.png", "icon-512.png", "icon-maskable-512.png",
  "vendor/leaflet/leaflet.js", "vendor/leaflet/leaflet.css",
  "vendor/leaflet/images/marker-icon.png", "vendor/leaflet/images/marker-icon-2x.png",
  "vendor/leaflet/images/marker-shadow.png", "vendor/leaflet/images/layers.png", "vendor/leaflet/images/layers-2x.png",
  "data/battles.json", "data/updates.json", "fieldguide.html"
];

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await Promise.allSettled(SHELL.map((u) => c.add(new Request(u, { cache: "reload" }))));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith("bh-") && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;           // maps, Wikipedia, YouTube: straight to the network

  // Fresh data first, saved copy when offline
  if (url.pathname.endsWith("/data/updates.json") || url.pathname.endsWith("/data/battles.json")) {
    e.respondWith((async () => {
      try {
        const res = await fetch(req, { cache: "no-store" });
        if (res.ok) { (await caches.open(CACHE)).put(url.pathname, res.clone()); }
        return res;
      } catch (err) {
        return (await caches.match(url.pathname)) || Response.error();
      }
    })());
    return;
  }

  // Everything else: show the saved copy instantly, refresh it in the background
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    const net = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => null);
    return hit || (await net) || Response.error();
  })());
});
