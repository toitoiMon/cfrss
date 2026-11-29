/* Static shell only. Private API data is managed by session-scoped IndexedDB.
 * Bump this version whenever the bundled app or styles change. */
const APP_CACHE = 'rss-app-v15';
const SHELL = ['/', '/index.html', '/css/styles.css', '/js/main.js', '/manifest.json', '/icons/logo.svg'];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(APP_CACHE).then(cache => cache.addAll(SHELL.map(url => new Request(url, { cache:'reload' })))));
  // An update waits until the reader accepts it or closes all old tabs.
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if ((key.startsWith('rss-app-') && key !== APP_CACHE) || key.startsWith('rss-articles-')) await caches.delete(key);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const request = event.request, url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (!SHELL.includes(url.pathname) && request.mode !== 'navigate') return;
  event.respondWith((async () => {
    const cache = await caches.open(APP_CACHE);
    const key = request.mode === 'navigate' ? '/index.html' : url.pathname;
    const cached = await cache.match(key);
    if (cached) return cached;
    const response = await fetch(request);
    if (response.ok && SHELL.includes(url.pathname)) await cache.put(key, response.clone());
    return response;
  })());
});
self.addEventListener('message', event => { if (event.data?.type === 'SKIP_WAITING') self.skipWaiting(); });
