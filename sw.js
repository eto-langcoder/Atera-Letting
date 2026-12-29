/* Saves the app's own files on the phone so it opens without a connection. It never sees your records.
   When you upload changed files, change the version below so phones pick them up. */
const VERSION = 'lettings-1';
const FILES = ['./', 'index.html', 'store.js', 'sql-wasm.js', 'sql-wasm.wasm', 'manifest.webmanifest', 'icon-180.png', 'icon-512.png'];
self.addEventListener('install', e => e.waitUntil((async () => {
  const cache = await caches.open(VERSION);
  await cache.addAll(FILES.map(f => new Request(f, {cache: 'reload'})));
  await self.skipWaiting();
})()));
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const key of await caches.keys()) if (key.startsWith('lettings-') && key !== VERSION) await caches.delete(key);
  await self.clients.claim();
})()));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.registration.scope)) return;
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const page = e.request.mode === 'navigate';
    return await cache.match(page ? 'index.html' : e.request, {ignoreSearch: true}) || fetch(e.request);
  })());
});
