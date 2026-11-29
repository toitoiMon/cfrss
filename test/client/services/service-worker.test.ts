import { beforeEach, afterEach, it, expect, vi } from 'vitest';
let hooks: Record<string, (event: any) => void>, cached: Map<string, Response>, deleteCache: ReturnType<typeof vi.fn>, fetchMock: ReturnType<typeof vi.fn>, put: ReturnType<typeof vi.fn>, skipWaiting: ReturnType<typeof vi.fn>;
beforeEach(async () => {
    vi.resetModules();
    hooks = {};
    cached = new Map();
    put = vi.fn();
    deleteCache = vi.fn();
    fetchMock = vi.fn();
    skipWaiting = vi.fn();
    vi.stubGlobal('self', { location: { origin: 'https://reader.test' }, clients: { claim: vi.fn() }, skipWaiting, addEventListener: (name: string, fn: (event: any) => void) => { hooks[name] = fn; } });
    vi.stubGlobal('caches', { keys: vi.fn().mockResolvedValue(['rss-app-v14', 'rss-articles-v1', 'rss-app-v15', 'unrelated-app']), delete: deleteCache, open: vi.fn().mockResolvedValue({ match: (key: string) => Promise.resolve(cached.get(key)), put }) });
    vi.stubGlobal('fetch', fetchMock);
    // Standalone browser Service Worker script, not a TypeScript module.
    // @ts-expect-error Plain browser JavaScript has no declaration file.
    await import('../../../public/sw.js');
});
afterEach(() => vi.unstubAllGlobals());
it('serves a cached shell without waiting for the network', async () => {
    cached.set('/js/main.js', new Response('cached bundle'));
    let response!: Promise<Response>;
    hooks.fetch({ request: new Request('https://reader.test/js/main.js'), respondWith: (value: Promise<Response>) => response = value });
    expect(await (await response).text()).toBe('cached bundle');
    expect(fetchMock).not.toHaveBeenCalled();
});
it('never intercepts authenticated/private API responses, writes or third-party images', () => {
    for (const request of [new Request('https://reader.test/api/articles', { headers: { Authorization: 'Bearer offline-test-browser' } }), new Request('https://reader.test/js/main.js', { method: 'POST' }), new Request('https://example.test/image.jpg')]) {
        const respondWith = vi.fn();
        hooks.fetch({ request, respondWith });
        expect(respondWith).not.toHaveBeenCalled();
    }
    expect(put).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
});
it('removes only obsolete app/private caches and activates updates only on the explicit message', async () => {
    let done!: Promise<void>;
    hooks.activate({ waitUntil: (value: Promise<void>) => done = value });
    await done;
    expect(deleteCache.mock.calls.map(call => call[0])).toEqual(['rss-app-v14', 'rss-articles-v1']);
    hooks.message({ data: { type: 'ONLINE_RECOVERY' } });
    expect(skipWaiting).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    hooks.message({ data: { type: 'SKIP_WAITING' } });
    expect(skipWaiting).toHaveBeenCalledOnce();
});
