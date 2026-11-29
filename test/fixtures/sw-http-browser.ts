/** Manual real-browser fixture. No network accounts or credentials. */
import { openReaderSession, saveReaderValue, cachedReaderValue, recordOpenedArticle, recentArticleIds } from '../../src/client/services/reader-cache';
const output = document.querySelector('pre')!;
async function inspect(): Promise<void> {
  await openReaderSession();
  const names = await caches.keys(), shell = [];
  for (const name of names) {
    const cache = await caches.open(name);
    for (const request of await cache.keys()) {
      const response = await cache.match(request);
      shell.push({ cache: name, path: new URL(request.url).pathname, redirected: response?.redirected });
    }
  }
  output.textContent = JSON.stringify({ caches: names, shell, body: (await cachedReaderValue('bodies', 'synthetic'))?.value, history: await recentArticleIds() }, null, 2);
}
document.getElementById('inspect')!.onclick = () => void inspect();
document.getElementById('seed')!.onclick = async () => {
  await openReaderSession();
  await saveReaderValue('bodies', 'synthetic', { htmlContent: '<p>Synthetic cached article</p>' });
  await recordOpenedArticle('synthetic'); await inspect();
};
navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).then(async () => {
  await navigator.serviceWorker.ready; await inspect();
}).catch(() => { output.textContent = 'Registration failed'; });
void inspect();
