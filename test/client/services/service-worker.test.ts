import { beforeEach, afterEach, it, expect, vi } from 'vitest';
const WorkersRequest=Request;
let hooks: Record<string, (event: any) => void>, cached: Map<string, Response>, deleteCache: ReturnType<typeof vi.fn>, fetchMock: ReturnType<typeof vi.fn>, put: ReturnType<typeof vi.fn>, skipWaiting: ReturnType<typeof vi.fn>, navigate: ReturnType<typeof vi.fn>;
beforeEach(async () => {
    // This script runs in the browser, not in a Worker. workerd lacks the
    // browser's cache:'reload' mode; adapt only that field here. Real HTTP and
    // browser redirect/upgrade coverage is additionally run in WebKit.
    vi.stubGlobal('Request',class extends WorkersRequest { constructor(input:RequestInfo|URL,init?:RequestInit){super(input,{...init,cache:undefined});Object.defineProperty(this,'cache',{value:init?.cache??'default'});} });
    vi.resetModules(); hooks = {}; cached = new Map(); put = vi.fn(); deleteCache = vi.fn(); skipWaiting = vi.fn(); navigate=vi.fn().mockResolvedValue(null);
    fetchMock=vi.fn().mockImplementation((r:Request)=>Promise.resolve(new Response('asset',{headers:{'Content-Type':new URL(r.url).pathname==='/'?'text/html':'text/javascript'}})));
    vi.stubGlobal('self', { location: { origin: 'https://reader.test' }, clients: { claim: vi.fn(), matchAll:vi.fn().mockResolvedValue([{url:'https://reader.test/#/articles',navigate}]) }, skipWaiting, addEventListener: (name: string, fn: (event: any) => void) => { hooks[name] = fn; } });
    vi.stubGlobal('caches', { keys: vi.fn().mockResolvedValue(['rss-app-v14', 'rss-articles-v1', 'rss-app-v15', 'rss-app-v16','unrelated-app']), delete: deleteCache, open: vi.fn().mockResolvedValue({ match: (key: string) => Promise.resolve(cached.get(key)), put }) });
    vi.stubGlobal('fetch', fetchMock);
    // @ts-expect-error Standalone browser JavaScript has no declaration file.
    await import('../../../public/sw.js');
});
afterEach(() => vi.unstubAllGlobals());
function lifecycle(name:string):Promise<void>{let done!:Promise<void>;hooks[name]({waitUntil:(value:Promise<void>)=>done=value});return done;}
async function shell(path:string,mode='navigate'):Promise<Response>{let response!:Promise<Response>;hooks.fetch({request:{url:'https://reader.test'+path,method:'GET',mode},respondWith:(value:Promise<Response>)=>response=value});return response;}
it('serves a cached static asset without waiting for the network', async () => {
    cached.set('/js/main.js', new Response('cached bundle'));
    expect(await (await shell('/js/main.js','cors')).text()).toBe('cached bundle'); expect(fetchMock).not.toHaveBeenCalled();
});
it('never intercepts private API responses, writes or third-party images', () => {
    for (const request of [new Request('https://reader.test/api/articles', { headers: { Authorization: 'Bearer offline-test-browser' } }), new Request('https://reader.test/js/main.js', { method: 'POST' }), new Request('https://example.test/image.jpg')]) {
        const respondWith = vi.fn(); hooks.fetch({ request, respondWith }); expect(respondWith).not.toHaveBeenCalled();
    }
    expect(put).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled();
});
it('precaches only the canonical root with redirects rejected and automatically rescues broken v15 clients',async()=>{
 await lifecycle('install');expect(fetchMock.mock.calls.map(call=>new URL(call[0].url).pathname)).not.toContain('/index.html');
 expect(fetchMock.mock.calls.every(call=>call[0].redirect==='manual')).toBe(true);expect(skipWaiting).toHaveBeenCalledOnce();
 await lifecycle('activate');expect(deleteCache.mock.calls.map(call=>call[0])).toEqual(['rss-app-v14','rss-articles-v1','rss-app-v15']);
 expect(navigate).toHaveBeenCalledExactlyOnceWith('https://reader.test/#/articles');
});
it('leaves healthy future upgrades waiting for the explicit update message',async()=>{
 vi.mocked(caches.keys).mockResolvedValue(['rss-app-v16']);await lifecycle('install');await lifecycle('activate');
 expect(skipWaiting).not.toHaveBeenCalled();expect(navigate).not.toHaveBeenCalled();hooks.message({data:{type:'SKIP_WAITING'}});expect(skipWaiting).toHaveBeenCalledOnce();
});
it('does not activate an installation whose canonical root redirects',async()=>{
 fetchMock.mockImplementation((r:Request)=>Promise.resolve(new Response(null,{status:new URL(r.url).pathname==='/'?307:200,headers:{Location:'https://example.test/'}})));
 await expect(lifecycle('install')).rejects.toThrow('direct same-origin');expect(skipWaiting).not.toHaveBeenCalled();
});
it('uses the root for navigation and rejects redirected cache entries rather than serving them',async()=>{
 const poisoned=new Response('poison');Object.defineProperty(poisoned,'redirected',{value:true});cached.set('/',poisoned);
 const response=await shell('/index.html');expect(response.redirected).toBe(false);expect(await response.text()).toBe('asset');
 expect(fetchMock.mock.calls[0][0].url).toBe('https://reader.test/');expect(put.mock.calls[0][0]).toBe('/');
});
