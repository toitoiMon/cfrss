import { afterEach, describe, expect, it, vi } from 'vitest';
import { XMLParser } from 'fast-xml-parser';
import ploum from '../fixtures/ploum-like.atom.xml?raw';
import { fetchParsedFeed, fetchSingleFeed, parseFeed, refreshAllFeeds, FETCH_USER_AGENTS, FEED_ACCEPT } from '../../src/services/content-fetcher';
import { probeUrl } from '../../src/utils/url-validator';

const sub = { id: 's', url: 'https://example.com/feed', title: 'Feed', categoryId: 'default', createdAt: '', lastFetchedAt: '2026-11-26T00:00:00Z' };
const rss = (items = '') => `<rss version="2.0"><channel><title>Feed</title>${items}</channel></rss>`;
const item = (id: number, content = 'Body') => `<item><title>Article ${id}</title><link>https://example.com/${id}</link><pubDate>${new Date(Date.UTC(2020, 0, id)).toUTCString()}</pubDate><description><![CDATA[${content}]]></description></item>`;
afterEach(() => vi.unstubAllGlobals());

describe('phase 1 feed regressions', () => {
  it('imports all ten historical Ploum-style synthetic entries with complete, independently decoded HTML', async () => {
    const independent = new XMLParser({ ignoreAttributes: false, parseTagValue: false, trimValues: false }).parse(ploum).feed.entry;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(ploum)));
    const result = await refreshAllFeeds([sub]);
    expect(result.failures).toEqual([]);
    expect(result.successes[0].articles).toHaveLength(10);
    for (let i = 0; i < 10; i++) {
      expect(result.successes[0].articles[i].htmlContent).toBe(independent[i].content['#text'].trim());
      expect(result.successes[0].articles[i].sourceUrl).toMatch(/^https:\/\/ploum.example\//);
    }
  });

  it('reads dc:date with its timezone and prefers pubDate when both exist', () => {
    const xml = rss('<item><title>Service Public</title><link>https://example.com/a</link><dc:date>2026-11-26T00:00:00+01:00</dc:date></item>');
    expect(parseFeed(xml, { strict: true }).articles[0].publishedAt).toBe('2026-11-25T23:00:00.000Z');
    expect(parseFeed(xml.replace('<dc:date>', '<pubDate>Wed, 25 Nov 2026 10:00:00 GMT</pubDate><dc:date>'), { strict: true }).articles[0].publishedAt).toBe('2026-11-25T10:00:00.000Z');
  });

  it('supports declared Atom prefixes without rewriting literal examples inside CDATA', () => {
    const xml = '<a:feed xmlns:a="http://www.w3.org/2005/Atom"><a:title>Feed</a:title><a:entry><a:title>Entry</a:title><a:link href="https://example.com/a"/><a:updated>2020-01-01T00:00:00Z</a:updated><a:content type="html"><![CDATA[<pre>&lt;a:entry&gt;</pre><p>tail</p>]]></a:content></a:entry></a:feed>';
    expect(parseFeed(xml, { strict: true }).articles[0]).toMatchObject({ title: 'Entry', htmlContent: '<pre>&lt;a:entry&gt;</pre><p>tail</p>' });
  });

  it('does not find extra feed entries or channel endings inside CDATA examples or comments', () => {
    const xml = rss(item(1, '<p>Example: </channel><item><title>example</title></item></p>') + '<!-- <item>not real</item> -->');
    expect(parseFeed(xml, { strict: true }).articles).toHaveLength(1);
  });

  it('selects the ten most recent valid unseen entries and progresses on the next refresh', async () => {
    const xml = rss('<item><title>Bad URL</title><link>javascript:alert(1)</link></item>' + Array.from({ length: 22 }, (_, i) => item(i + 1)).join(''));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(xml)));
    const first = await fetchParsedFeed(sub.url);
    expect(first.articles).toHaveLength(10);
    expect(first.articles[0].sourceUrl).toBe('https://example.com/22');
    const second = await fetchParsedFeed(sub.url, undefined, { excludedUrls: new Set(first.articles.map((a) => a.sourceUrl)) });
    expect(second.articles).toHaveLength(10);
    expect(second.articles[0].sourceUrl).toBe('https://example.com/12');
    expect(second.articles.every((a) => !first.articles.some((b) => b.sourceUrl === a.sourceUrl))).toBe(true);
  });

  it('keeps a complete 300 KiB article and advances at a complete-entry budget boundary', async () => {
    const body = '<p>' + 'x'.repeat(300 * 1024) + '</p><p>END-OF-ARTICLE</p>';
    const xml = rss(item(2, body) + item(1, 'Second'));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(xml)));
    const first = await fetchParsedFeed(sub.url);
    expect(first.articles).toHaveLength(1);
    expect(first.articles[0].htmlContent).toBe(body);
    expect(first.warnings?.join()).toContain('budget');
    const second = await fetchParsedFeed(sub.url, undefined, { excludedUrls: new Set([first.articles[0].sourceUrl]) });
    expect(second.articles[0].htmlContent).toBe('Second');
  });

  it('reports a single-entry limit explicitly and still processes other complete entries', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(rss(item(2, 'x'.repeat(1024 * 1024 + 1)) + item(1)))));
    const result = await fetchParsedFeed(sub.url);
    expect(result.articles).toHaveLength(1);
    expect(result.warnings?.join()).toContain('1 MiB');
  });

  it.each([
    '<html><body>Access denied</body></html>',
    '<html><feed><title>Not the document root</title></feed></html>',
    '<rss><channel><item></channel></rss>',
    '<rss><channel><title>&#x110000;</title></channel></rss>',
    '<!DOCTYPE rss [<!ENTITY x "test">]><rss><channel/></rss>',
    '',
  ])('rejects a 200 error page or malformed XML: %s', async (body) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
    const result = await refreshAllFeeds([sub]);
    expect(result.successes).toEqual([]);
    expect(result.failures[0].reason).toBe('parse_error');
    expect((await probeUrl(sub.url)).valid).toBe(false);
  });

  it.each([rss(), '<feed xmlns="http://www.w3.org/2005/Atom"><title>Empty</title></feed>'])('accepts a well-formed empty feed', async (xml) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(xml)));
    const result = await refreshAllFeeds([sub]);
    expect(result.failures).toEqual([]);
    expect(result.successes[0].articles).toEqual([]);
    expect((await probeUrl(sub.url)).valid).toBe(true);
  });

  it('uses identical Framablog request headers, 15-second policy and finite 403 retry for probe and refresh', async () => {
    const mock = vi.fn(async (_url: string, options: RequestInit) => {
      const headers = options.headers as Record<string, string>;
      return headers['User-Agent'] === FETCH_USER_AGENTS[0]
        ? new Response('Forbidden', { status: 403 }) : new Response(rss(item(1)));
    });
    vi.stubGlobal('fetch', mock);
    expect((await probeUrl('https://framablog.org/feed/')).valid).toBe(true);
    expect(await fetchSingleFeed('https://framablog.org/feed/')).toHaveLength(1);
    expect(mock).toHaveBeenCalledTimes(4);
    for (let i = 0; i < 4; i++) {
      expect(mock.mock.calls[i][1].headers).toEqual({ 'User-Agent': FETCH_USER_AGENTS[i % 2], Accept: FEED_ACCEPT });
      expect(mock.mock.calls[i][1].signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('preserves the download cap and classifies HTTP and network failures separately', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('body', { headers: { 'Content-Length': String(6 * 1024 * 1024) } })));
    expect((await refreshAllFeeds([sub])).failures[0].reason).toBe('resource_limit');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Forbidden', { status: 403 })));
    expect((await refreshAllFeeds([sub])).failures[0].reason).toBe('http_error');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('DNS unavailable'); }));
    expect((await refreshAllFeeds([sub])).failures[0].reason).toBe('network_error');
  });

  it('does not double-decode HTML text into executable markup', () => {
    const xml = rss(item(1, '<p>&lt;img src=x onerror=alert(1)&gt; &amp; text</p>'));
    expect(parseFeed(xml, { strict: true }).articles[0].htmlContent).toBe('<p>&lt;img src=x onerror=alert(1)&gt; &amp; text</p>');
  });
});
