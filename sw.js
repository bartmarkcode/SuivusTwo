// Hält eine Kopie der App bereit, damit sie auch ohne Netz startet. Immer zuerst das Netz, damit Updates sofort ankommen.
const CACHE = "suivustwo-3";
const FILES = ["./", "style.css", "app.js", "config.js", "net.js", "spotify.js", "recommender.js", "deezer.js", "cover.js", "name.js", "deezer.html", "manifest.webmanifest", "icons/192.png"];

self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith("suivustwo-") && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || !url.href.startsWith(self.registration.scope)) return; // Spotify & Co. nie anfassen
  // Adressen mit Anmeldecode oder geteiltem Link nicht als Schlüssel ablegen
  const key = url.origin + url.pathname;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(url.href, { cache: "no-cache" });
      if (res.ok && !res.redirected) await cache.put(key, res.clone());
      return res;
    } catch (err) {
      const copy = await cache.match(key);
      if (copy) return copy;
      throw err;
    }
  })());
});
