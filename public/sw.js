/* Static shell only. Private reading data lives in session-scoped IndexedDB. */
const APP_CACHE = 'rss-app-v16';
// Cloudflare redirects /index.html to /. Never cache the redirected HTML response.
const SHELL = ['/', '/css/styles.css', '/js/main.js', '/manifest.json', '/icons/logo.svg'];
const BROKEN_CACHE = 'rss-app-v15';
function plainResponse(response) {
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
async function loadAsset(path) {
  const response = await fetch(new Request(new URL(path, self.location.origin), { cache: 'reload', redirect: 'manual' }));
  if (response.status !== 200 || response.redirected || response.type === 'opaqueredirect'
    || (response.url && new URL(response.url).origin !== self.location.origin)
    || (path === '/' && !response.headers.get('Content-Type')?.includes('text/html'))) {
    throw new Error('App shell asset is not a direct same-origin response');
  }
  return plainResponse(response);
}
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(APP_CACHE);
    await Promise.all(SHELL.map(async path => cache.put(path, await loadAsset(path))));
    // Emergency recovery: broken v15 clients cannot reach the in-page update UI.
    // Other upgrades keep the normal user-confirmed waiting lifecycle.
    if ((await caches.keys()).includes(BROKEN_CACHE)) await self.skipWaiting();
  })());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys(), recovering = keys.includes(BROKEN_CACHE);
    for (const key of keys) if ((key.startsWith('rss-app-') && key !== APP_CACHE) || key.startsWith('rss-articles-')) await caches.delete(key);
    await self.clients.claim();
    if (recovering) {
      for (const client of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) {
        if (new URL(client.url).origin === self.location.origin) {
          // Do not await navigation inside activate: its fetch waits for activation.
          void client.navigate(client.url).catch(() => undefined);
        }
      }
    }
  })());
});
self.addEventListener('fetch', event => {
  const request = event.request, url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (!SHELL.includes(url.pathname) && url.pathname !== '/index.html' && request.mode !== 'navigate') return;
  event.respondWith((async () => {
    const cache = await caches.open(APP_CACHE);
    const key = request.mode === 'navigate' || url.pathname === '/index.html' ? '/' : url.pathname;
    const cached = await cache.match(key);
    if (cached?.ok && !cached.redirected) return plainResponse(cached);
    const response = await loadAsset(key);
    await cache.put(key, response.clone());
    return response;
  })());
});
self.addEventListener('message', event => { if (event.data?.type === 'SKIP_WAITING') self.skipWaiting(); });
