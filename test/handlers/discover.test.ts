import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../../src/index';
import { setupTestDatabase } from '../setup';
const bindings = { DB: env.DB, AUTH_TOKEN: 'offline-test-reader', ENCRYPTION_KEY: 'offline-test-encryption' };
async function discover(exclude: string[] = [], auth = true) {
  return app.fetch(new Request('https://reader.example/api/discover', { method: 'POST', headers: {
    'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer offline-test-reader' } : {}),
  }, body: JSON.stringify({ exclude }) }), bindings);
}
beforeEach(async () => {
  await setupTestDatabase(env.DB);
  await env.DB.prepare('DELETE FROM bookmarks').run(); await env.DB.prepare('DELETE FROM articles').run(); await env.DB.prepare('DELETE FROM subscriptions').run();
  for (const id of ['news', 'blog', 'culture']) await env.DB.prepare('INSERT INTO subscriptions (id,url,title) VALUES (?,?,?)').bind(id, `https://example.com/${id}`, id).run();
});
afterEach(() => vi.unstubAllGlobals());
async function seed(source: string, n: number, read = 0) {
  const queries = Array.from({ length: n }, (_, i) => env.DB.prepare("INSERT INTO articles (id,subscription_id,title,source_url,is_read,content_path,published_at) VALUES (?,?,?,?,?,'','2001-01-01')")
    .bind(`${source}-${read}-${i}`, source, `Title ${i}`, `https://example.com/${source}-${read}-${i}`, read));
  if (queries.length) await env.DB.batch(queries);
}
it('requires the existing login and validates bounded exclusion lists', async () => {
  expect((await discover([], false)).status).toBe(401);
  expect((await discover(Array(501).fill('a'))).status).toBe(400);
});
it('samples 10 historical unread articles with balanced sources and no AI/read/bookmark writes', async () => {
  await seed('news', 80); await seed('blog', 10); await seed('culture', 10); await seed('news', 10, 1);
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
  const { articles } = await (await discover()).json() as { articles: Array<{ id: string; subscriptionId: string; isRead: boolean }> };
  expect(articles).toHaveLength(10); expect(new Set(articles.map(a => a.id)).size).toBe(10);
  expect(articles.every(a => !a.isRead)).toBe(true);
  for (const source of ['news', 'blog', 'culture']) expect(articles.filter(a => a.subscriptionId === source).length).toBeGreaterThanOrEqual(3);
  expect(fetch).not.toHaveBeenCalled();
  expect(await env.DB.prepare('SELECT COUNT(*) n FROM articles WHERE is_read=1').first()).toMatchObject({ n: 10 });
  expect(await env.DB.prepare('SELECT COUNT(*) n FROM bookmarks').first()).toMatchObject({ n: 0 });
});
it('avoids session picks when enough unseen items remain; falls back to read items', async () => {
  await seed('news', 4); await seed('blog', 20, 1);
  const first = await (await discover()).json() as { articles: Array<{ id: string; isRead: boolean }> };
  expect(first.articles.filter(a => !a.isRead)).toHaveLength(4);
  expect(first.articles.slice(0, 4).every(a => !a.isRead)).toBe(true);
  const ids = first.articles.map(a => a.id);
  const second = await (await discover(ids)).json() as typeof first;
  expect(second.articles).toHaveLength(10); expect(second.articles.some(a => ids.includes(a.id))).toBe(false);
});
it('fills the last partial unseen batch without duplicating within it; handles empty libraries', async () => {
  expect(await (await discover()).json()).toEqual({ articles: [] });
  await seed('blog', 12);
  const first = await (await discover()).json() as { articles: Array<{ id: string }> };
  const second = await (await discover(first.articles.map(a => a.id))).json() as typeof first;
  expect(second.articles).toHaveLength(10); expect(new Set(second.articles.map(a => a.id)).size).toBe(10);
  expect(second.articles.filter(a => !first.articles.some(b => b.id === a.id))).toHaveLength(2);
});
