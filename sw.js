// Valence en direct : cache pour ouvrir l'appli vite (et même sans réseau, avec les horaires déjà vus).
// Pages et scripts : réseau d'abord, cache si hors ligne. MapLibre (URL versionnée) : cache d'abord.
// Les positions en direct (GTFS-RT, Libélo) et les tuiles de carte ne passent pas par le cache.
const CACHE = "vd-v2";
const SHELL = ["./", "index.html", "style.css", "apple.css", "app.js", "icon.svg", "manifest.webmanifest", "icons/apple-180.png", "data/base.json"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (u.host === "unpkg.com") {
    e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request).then((r) => { const c = r.clone(); caches.open(CACHE).then((x) => x.put(e.request, c)); return r; })));
    return;
  }
  if (u.origin !== location.origin) return;
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok) { const c = r.clone(); caches.open(CACHE).then((x) => x.put(e.request, c)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
