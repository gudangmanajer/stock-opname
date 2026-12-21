/* Service worker Stock Opname — auto-generated saat build, jangan diedit manual. */
const CACHE = 'so-cache-7c36a6193d95';
const ASSETS = [
  "index.html",
  "styles.css",
  "fonts.css",
  "app.js",
  "register-sw.js",
  "config.js",
  "manifest.webmanifest",
  "fonts/inter-latin-400-normal.woff2",
  "fonts/inter-latin-500-normal.woff2",
  "fonts/inter-latin-600-normal.woff2",
  "fonts/inter-latin-700-normal.woff2",
  "fonts/inter-latin-800-normal.woff2",
  "icons/favicon.png",
  "icons/icon-192.png",
  "icons/icon-512-maskable.png",
  "icons/icon-512.png",
  "icons/icon.svg",
  "vendor/xlsx.js"
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(ASSETS.map((a) => new URL(a, self.registration.scope).href)))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Terima perintah dari halaman untuk langsung mengaktifkan versi baru (tombol "Muat ulang").
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Jangan cache request ke Supabase / backend API.
  if (url.origin !== self.location.origin) return;
  // Navigasi (HTML) → network-first agar update build langsung terlihat; aset statis → cache-first.
  const isNavigation = req.mode === 'navigate';
  event.respondWith(
    (isNavigation
      ? fetch(req).then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      }).catch(async () => (await caches.match(req)) || caches.match(new URL('index.html', self.registration.scope).href))
      : caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.status === 200 && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(req, copy));
          }
          return res;
        });
      }))
  );
});
