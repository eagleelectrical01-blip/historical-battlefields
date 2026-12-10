// Service worker - Historical Battlefields of South Africa
// Bump VERSION whenever you publish a new index.html so installed copies show the "updated" bar.
const VERSION = "v1.1.0";
const VOICE_CACHE = "bhvoice";   // recordings live here so an app update never deletes them (file names change when the text changes)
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

  // Voice recordings: saved copy first, fetched once and kept
  if (/\/audio\/[^/]+\.mp3$/.test(url.pathname)) {
    if (req.headers.has("range")) return;
    e.respondWith((async () => {
      const vc = await caches.open(VOICE_CACHE);
      const hit = await vc.match(url.pathname);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.status === 200) { try { await vc.put(url.pathname, res.clone()); } catch (err) {} }
      return res;
    })());
    return;
  }

  // Fresh data first, saved copy when offline
  if (url.pathname.endsWith("/data/updates.json") || url.pathname.endsWith("/data/battles.json") || url.pathname.endsWith("/audio/manifest.json")) {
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
