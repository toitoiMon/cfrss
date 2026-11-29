import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { openReaderSession, resetReaderSession, saveReaderValue, cachedReaderValue, currentReaderEpoch } from '../../../src/client/services/reader-cache';
import { getArticles, getArticleDetail, getSubscriptions, readerDataState, readerLastError, articlePageKey, refreshFeeds, refreshFeedback, setAuthToken } from '../../../src/client/services/api';
const article = { id: 'a', subscriptionId: 's', title: 'Cached article', author: '', summary: 'Summary', sourceUrl: 'https://example.test/a', publishedAt: '2026-01-01', fetchedAt: '2026-01-02', contentUrl: '', isRead: false };
const response = (data: unknown, status = 200) => Response.json(data, { status });
beforeEach(async () => { const storage = new Map(); vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) }); await resetReaderSession(); await openReaderSession(); setAuthToken('offline-test-reader'); });
afterEach(async () => { await resetReaderSession(); vi.unstubAllGlobals(); });
it('loads an uncached first page, then returns it without waiting for a slow network', async () => {
    const network = vi.fn().mockResolvedValue(response({ articles: [article], limit: 20, offset: 0, truncated: false }));
    vi.stubGlobal('fetch', network);
    await getArticles({ limit: 20 });
    network.mockImplementation(() => new Promise(() => { }));
    expect((await getArticles({ limit: 20 })).articles[0].title).toBe('Cached article');
    expect(network).toHaveBeenCalledOnce();
    expect(readerDataState(articlePageKey({ limit: 20 }))).toBe('cached');
});
it('retains cached lists on HTTP503 and does not replace them with a successful empty response', async () => {
    const network = vi.fn().mockResolvedValue(response({ articles: [article], limit: 20, offset: 0, truncated: false }));
    vi.stubGlobal('fetch', network);
    await getArticles();
    network.mockResolvedValue(response({ code: 'SERVICE_UNAVAILABLE', message: 'Unavailable', retryable: true }, 503));
    expect((await getArticles(undefined, true)).articles).toHaveLength(1);
    expect(readerDataState(articlePageKey())).toBe('offline');
    expect(readerLastError(articlePageKey())).toMatchObject({status:503,code:'SERVICE_UNAVAILABLE'});
});
it('opens an already cached body offline and persists no unexpected credential-shaped server fields', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ article: { ...article, htmlContent: '<p>Visible text</p>', apiKey: 'offline-test-not-persisted', authorization: 'synthetic' } })));
    await getArticleDetail('a');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Offline')));
    expect((await getArticleDetail('a')).htmlContent).toBe('<p>Visible text</p>');
    const stored = await cachedReaderValue('bodies', 'a');
    expect(JSON.stringify(stored)).not.toContain('offline-test-not-persisted');
    expect(JSON.stringify(stored)).not.toContain('authorization');
});
it('never substitutes private cache after explicit reader authentication rejection', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ subscriptions: [{ id: 's', title: 'Private', url: 'https://example.test/feed', categoryId: 'default' }] })));
    await getSubscriptions();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ code: 'UNAUTHORIZED', message: 'Expired', retryable: false }, 401)));
    await expect(getSubscriptions(true)).rejects.toMatchObject({ status: 401 });
    expect(await cachedReaderValue('catalog', 'subscriptions')).toBeNull();
});
it.each([200, 401, 503])('discards a late HTTP%s response after credentials change without clearing the new cache or retrying', async status => {
    let finish!: (value: Response) => void;
    const network = vi.fn().mockImplementationOnce(() => new Promise(resolve => finish = resolve));
    vi.stubGlobal('fetch', network);
    const old = getSubscriptions(true);
    const rejected = expect(old).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
    for (let i = 0; i < 30 && !finish; i++) await new Promise(resolve => setTimeout(resolve, 0));
    await resetReaderSession(); setAuthToken('offline-test-new-reader'); await openReaderSession();
    await saveReaderValue('catalog', 'subscriptions', [{ id: 'new-session' }]);
    const generation = currentReaderEpoch();
    finish(response(status === 200 ? { subscriptions: [{ id: 'old-session' }] } : { code: 'UNAUTHORIZED', message: 'Old session', retryable: false }, status));
    await rejected;
    expect(currentReaderEpoch()).toBe(generation);
    expect((await cachedReaderValue<{ id: string }[]>('catalog', 'subscriptions'))?.value).toEqual([{ id: 'new-session' }]);
    expect(network).toHaveBeenCalledOnce();
});
it('does not retry an old network failure with newly selected credentials', async () => {
    let fail!: (error: Error) => void;
    const network = vi.fn().mockImplementationOnce(() => new Promise((_resolve, reject) => fail = reject));
    vi.stubGlobal('fetch', network);
    const old = getSubscriptions(true);
    const rejected = expect(old).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
    for (let i = 0; i < 30 && !fail; i++) await new Promise(resolve => setTimeout(resolve, 0));
    await resetReaderSession(); setAuthToken('offline-test-new-reader'); await openReaderSession();
    fail(new TypeError('Old network failure'));
    await rejected;
    expect(network).toHaveBeenCalledOnce();
});
it('coalesces RSS refresh clicks, processes one subscription per request and never retries writes', async () => {
    let finish!: (value: Response) => void;
    const network = vi.fn().mockResolvedValueOnce(response({ subscriptions: [{ id: 's' }] })).mockImplementationOnce(() => new Promise(resolve => finish = resolve));
    vi.stubGlobal('fetch', network);
    const first = refreshFeeds(), second = refreshFeeds();
    expect(first).toBe(second);
    for (let i = 0; i < 30 && !finish; i++)
        await new Promise(resolve => setTimeout(resolve, 0));
    finish(response({ refreshed: 1, newArticles: 0, failures: [] }));
    const result = await first;
    expect(JSON.parse(network.mock.calls[1][1].body).ids).toEqual(['s']);
    expect(refreshFeedback(result)).toContain('没有新文章');
    expect(network).toHaveBeenCalledTimes(2);
    network.mockResolvedValueOnce(response({ subscriptions: [{ id: 's' }] })).mockRejectedValueOnce(new TypeError('Offline'));
    expect((await refreshFeeds()).failures).toHaveLength(1);
    expect(network).toHaveBeenCalledTimes(4);
});
it('refresh failure while listing subscriptions does not issue an unlimited RSS write', async () => {
    const network = vi.fn().mockRejectedValue(new TypeError('Offline'));
    vi.stubGlobal('fetch', network);
    await expect(refreshFeeds()).rejects.toThrow();
    expect(network.mock.calls.every(call => call[1].method === 'GET')).toBe(true);
});
it('stores only the feed origin and never reuses a cached placeholder URL for an online management edit',async()=>{
 const network=vi.fn().mockResolvedValue(response({subscriptions:[{id:'s',title:'Private feed',url:'https://name:offline-test-password@example.test/feed?token=offline-test-key',categoryId:'default'}]}));vi.stubGlobal('fetch',network);
 const fresh=await getSubscriptions(true,false);expect(fresh[0].url).toContain('/feed?token=');
 const stored=await cachedReaderValue<{url:string}[]>('catalog','subscriptions');expect(stored?.value[0].url).toBe('https://example.test');expect(JSON.stringify(stored)).not.toContain('offline-test-key');
 network.mockRejectedValue(new TypeError('Offline'));await expect(getSubscriptions(true,false)).rejects.toThrow();expect((await getSubscriptions())[0].title).toBe('Private feed');
});

it('continues serial RSS work after a failed request and reports partial success without retries',async()=>{
 const network=vi.fn().mockResolvedValueOnce(response({subscriptions:[{id:'one',title:'One'},{id:'two',title:'Two'}]}))
  .mockResolvedValueOnce(response({code:'UNKNOWN_ERROR',message:'synthetic resource error',retryable:false},503))
  .mockResolvedValueOnce(response({refreshed:1,newArticles:2,failures:[]}));vi.stubGlobal('fetch',network);
 const result=await refreshFeeds();expect(result).toMatchObject({refreshed:1,newArticles:2,failures:[{subscriptionId:'one',reason:'http_503'}]});
 expect(network).toHaveBeenCalledTimes(3);expect(refreshFeedback(result)).toContain('新增 2 篇');
 expect(JSON.parse(network.mock.calls[2][1].body).ids).toEqual(['two']);
});
