import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import ploum from '../fixtures/ploum-like.atom.xml?raw';
import { setupTestDatabase } from '../setup';
import { refreshSubscriptionsAndStore } from '../../src/services/feed-refresh';
import { encrypt } from '../../src/utils/crypto';
import { sanitizeArticleHtml } from '../../src/services/article-html';
import { XMLParser } from 'fast-xml-parser';
import app from '../../src/index';
import type { Env, Subscription } from '../../src/types';
import type { ArticleStorageData } from '../../src/services/content-store';

// Synthetic local-only test values. No production configuration is loaded.
const testEnv: Env = { DB: env.DB, ENCRYPTION_KEY: 'offline-test-encryption-value', AUTH_TOKEN: 'offline-test-auth-value' };
const subscription: Subscription = { id: 'phase1', url: 'https://ploum.net/atom_fr.xml', title: 'Ploum', categoryId: 'default', createdAt: '', lastFetchedAt: '2026-11-26T00:00:00Z' };
const archives: ArticleStorageData[] = [];

beforeEach(async () => {
  await setupTestDatabase(env.DB);
  await env.DB.prepare('DELETE FROM bookmarks').run();
  await env.DB.prepare('DELETE FROM articles').run();
  await env.DB.prepare('DELETE FROM subscriptions').run();
  await env.DB.prepare("DELETE FROM config WHERE key LIKE 'github_%'").run();
  await env.DB.prepare("INSERT INTO subscriptions (id,url,title,category_id,last_fetched_at) VALUES (?,?,?,'default',?)")
    .bind(subscription.id, subscription.url, subscription.title, subscription.lastFetchedAt).run();
  const config: Record<string, string> = {
    github_repo_owner: 'offline-owner', github_repo_name: 'offline-archive',
    github_token_encrypted: await encrypt('offline-test-value', testEnv.ENCRYPTION_KEY),
  };
  for (const [key, value] of Object.entries(config)) await env.DB.prepare('INSERT INTO config (key,value) VALUES (?,?)').bind(key, value).run();
  archives.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

function mockFeed(xml: string, secondXml?: string) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
    if (String(input) === subscription.url) return new Response(xml);
    if (secondXml && String(input) === 'https://example.com/second.xml') return new Response(secondXml);
    if (!String(input).startsWith('https://api.github.com/')) throw new Error('Unexpected test request');
    if (options?.method === 'PUT') {
      const { content } = JSON.parse(options.body as string);
      const bytes = Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
      archives.push(JSON.parse(new TextDecoder().decode(bytes)));
      return new Response('{}', { status: 201 });
    }
    return new Response('{}', { status: 404 });
  }));
}

describe('phase 1 import with isolated D1 and mocked GitHub', () => {
  it('recovers a previously refreshed zero-article Ploum-style subscription, archiving all ten complete bodies', async () => {
    mockFeed(ploum);
    const result = await refreshSubscriptionsAndStore(testEnv, [subscription]);
    expect(result.failures).toEqual([]);
    expect(result.newArticles).toBe(10);
    expect(archives).toHaveLength(10);
    const independent = new XMLParser({ ignoreAttributes: false, parseTagValue: false, trimValues: false }).parse(ploum).feed.entry;
    for (let i = 0; i < 10; i++) {
      expect(archives[i].htmlContent).toBe(await sanitizeArticleHtml(independent[i].content['#text'].trim(), archives[i].sourceUrl));
      expect(archives[i].htmlContent.length).toBeGreaterThan(1000);
      expect(archives[i].publishedAt.startsWith('2026-11-27')).toBe(false);
    }
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM articles').first<{ n: number }>())?.n).toBe(10);
  });

  it('deduplicates subsequent refreshes and preserves IDs, read state and bookmarks', async () => {
    mockFeed(ploum);
    await refreshSubscriptionsAndStore(testEnv, [subscription]);
    const article = await env.DB.prepare('SELECT id FROM articles LIMIT 1').first<{ id: string }>();
    await env.DB.prepare('UPDATE articles SET is_read=1 WHERE id=?').bind(article!.id).run();
    await env.DB.prepare('INSERT INTO bookmarks (article_id) VALUES (?)').bind(article!.id).run();
    const result = await refreshSubscriptionsAndStore(testEnv, [subscription]);
    expect(result.newArticles).toBe(0);
    expect(archives).toHaveLength(10);
    expect((await env.DB.prepare('SELECT is_read FROM articles WHERE id=?').bind(article!.id).first<{ is_read: number }>())?.is_read).toBe(1);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM bookmarks WHERE article_id=?').bind(article!.id).first<{ n: number }>())?.n).toBe(1);
  });

  it('advances through historical unseen articles with ten per refresh, even after initial import', async () => {
    const items = Array.from({ length: 22 }, (_, i) => `<item><title>Article ${i}</title><link>https://example.com/${i}</link><pubDate>${new Date(Date.UTC(2020, 0, i + 1)).toUTCString()}</pubDate><description>Body</description></item>`).join('');
    mockFeed(`<rss><channel><title>Historical</title>${items}</channel></rss>`);
    const counts = [];
    for (let i = 0; i < 4; i++) counts.push((await refreshSubscriptionsAndStore(testEnv, [subscription])).newArticles);
    expect(counts).toEqual([10, 10, 2, 0]);
    expect(archives).toHaveLength(22);
  });

  it('bounds imports across multiple feeds and gives deferred feeds priority next time', async () => {
    await env.DB.prepare("INSERT INTO subscriptions (id,url,title,category_id,last_fetched_at) VALUES ('second','https://example.com/second.xml','Second','default',?)")
      .bind(subscription.lastFetchedAt).run();
    mockFeed(ploum, ploum.replaceAll('https://ploum.example/', 'https://other.example/'));
    const second = { ...subscription, id: 'second', url: 'https://example.com/second.xml' };
    const first = await refreshSubscriptionsAndStore(testEnv, [subscription, second]);
    expect(first.newArticles).toBe(10);
    expect(first.warnings.some((w) => w.subscriptionId === 'second' && w.message.includes('batch'))).toBe(true);
    const deferred = await env.DB.prepare("SELECT last_fetched_at FROM subscriptions WHERE id='second'").first<{ last_fetched_at: string }>();
    expect(deferred?.last_fetched_at).toBe(subscription.lastFetchedAt);
    const caughtUp = await env.DB.prepare('SELECT last_fetched_at FROM subscriptions WHERE id=?').bind(subscription.id).first<{ last_fetched_at: string }>();
    const next = await refreshSubscriptionsAndStore(testEnv, [{ ...subscription, lastFetchedAt: caughtUp!.last_fetched_at }, second]);
    expect(next.newArticles).toBe(10);
    expect(archives).toHaveLength(20);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM articles WHERE subscription_id='second'").first<{ n: number }>())?.n).toBe(10);
  });

  it('sanitizes HTML before saving it to either storage target', async () => {
    mockFeed('<rss><channel><title>Feed</title><item><title>Safe</title><link>https://example.com/a</link><description><![CDATA[<p onclick="bad()">Body</p><script>bad()</script><img src="javascript:bad()" onerror="bad()">]]></description></item></channel></rss>');
    await refreshSubscriptionsAndStore(testEnv, [subscription]);
    expect(archives[0].htmlContent).toContain('<p>Body</p>');
    expect(archives[0].htmlContent).not.toMatch(/onclick|script|onerror|javascript/);
    const row = await env.DB.prepare('SELECT summary FROM articles').first<{ summary: string }>();
    expect(row?.summary).not.toMatch(/onclick|script|onerror|javascript/);
  });

  it('sanitizes an existing GitHub body on read without overwriting the archive', async () => {
    await env.DB.prepare("INSERT INTO articles (id,subscription_id,title,published_at,summary,content_path,source_url) VALUES ('stored',?,'Stored','2020-01-01','Summary','articles/stored.json','https://example.com/a')")
      .bind(subscription.id).run();
    const raw = '<p onmouseover="bad()">Stored body</p><script>bad()</script>';
    const mock = vi.fn(async () => new Response(JSON.stringify({ content: btoa(JSON.stringify({ id: 'stored', htmlContent: raw })), encoding: 'base64' })));
    vi.stubGlobal('fetch', mock);
    const response = await app.fetch(new Request('https://example.com/api/articles/stored', { headers: { Authorization: `Bearer ${testEnv.AUTH_TOKEN}` } }), testEnv);
    const { article } = await response.json() as { article: { htmlContent: string } };
    expect(article.htmlContent).toContain('<p>Stored body</p>');
    expect(article.htmlContent).not.toMatch(/onmouseover|<script/);
    expect(mock).toHaveBeenCalledOnce();
    expect(mock.mock.calls[0]).toHaveLength(2); // one archive GET, no upload
  });

  it('sanitizes legacy summary HTML on list and detail reads without changing the stored row', async () => {
    const raw = '<p onmouseover="bad()">Legacy</p><img onerror="bad()" src="javascript:bad()"><script>bad()</script>';
    await env.DB.prepare("INSERT INTO articles (id,subscription_id,title,published_at,summary,content_path,source_url) VALUES ('legacy',?,'Legacy','2020-01-01',?,'missing','javascript:bad()')")
      .bind(subscription.id, raw).run();
    await env.DB.prepare("DELETE FROM config WHERE key LIKE 'github_%'").run();
    const headers = { Authorization: `Bearer ${testEnv.AUTH_TOKEN}` };
    const detail = await (await app.fetch(new Request('https://example.com/api/articles/legacy', { headers }), testEnv)).json() as { article: { summary: string; sourceUrl: string } };
    expect(detail.article.summary).toContain('Legacy');
    expect(detail.article.summary).not.toMatch(/onmouseover|onerror|<script|javascript/);
    expect(detail.article.sourceUrl).toBe('');
    const list = await (await app.fetch(new Request('https://example.com/api/articles', { headers }), testEnv)).json() as { articles: { summary: string }[] };
    expect(list.articles[0].summary).not.toMatch(/onmouseover|onerror|<script|javascript/);
    expect((await env.DB.prepare("SELECT summary FROM articles WHERE id='legacy'").first<{ summary: string }>())?.summary).toBe(raw);
  });
});
