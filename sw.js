// Forts & Castles of SA – service worker. Bump VERSION when files change.
const VERSION='forts-v6';
const SHELL=['./','index.html','manifest.json','icon-192.png','icon-512.png','forts.json','videos.json'];
const LIB='https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/';
self.addEventListener('install',e=>{e.waitUntil(caches.open(VERSION).then(c=>c.addAll(SHELL)).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==VERSION).map(x=>caches.delete(x)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{
  if(e.request.method!=='GET')return;
  const u=new URL(e.request.url);
  // map library: cache-first so the map works with weak or no signal
  if(e.request.url.startsWith(LIB)){
    e.respondWith(caches.match(e.request).then(r=>r||fetch(e.request).then(n=>{if(n.ok){const c=n.clone();caches.open(VERSION).then(x=>x.put(e.request,c))}return n})));return;
  }
  if(u.origin!==location.origin)return; // Wikipedia, photos, maps, YouTube go straight to the network
  // network-first so new forts, videos and app updates appear immediately; cache for offline
  e.respondWith(fetch(e.request).then(r=>{if(r.ok&&!u.pathname.includes('/stem/')){const c=r.clone();caches.open(VERSION).then(x=>x.put(e.request,c))}return r})
    .catch(()=>caches.match(e.request,{ignoreSearch:true}).then(r=>r||(e.request.mode==='navigate'?caches.match('index.html'):Response.error()))));
});
