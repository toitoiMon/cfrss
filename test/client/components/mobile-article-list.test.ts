/**
 * MobileArticleList — unit tests.
 *
 * The Workers test pool has no DOM, so a minimal stub is installed before the
 * component is imported. We assert the Folo-style structure (title bar, pill tab,
 * circular action group, cards with source meta + thumbnail) and the article
 * interaction behaviour.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// --- Minimal DOM stub ---------------------------------------------------

class StubEl {
  tagName: string;
  className = '';
  id = '';
  type = '';
  value = '';
  textContent = '';
  title = '';
  alt = '';
  src = '';
  href = '';
  loading = '';
  tabIndex = 0;
  dateTime = '';
  children: StubEl[] = [];
  attrs: Record<string, string> = {};
  listeners: Record<string, ((e: unknown) => void)[]> = {};
  parent: StubEl | null = null;
  onerror: (() => void) | null = null;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  private _innerHTML = '';
  set innerHTML(v: string) {
    this._innerHTML = v;
    if (v === '') this.children = [];
  }
  get innerHTML(): string {
    return this._innerHTML;
  }

  get classList() {
    const self = this;
    return {
      add: (c: string) => { if (!self.className.split(' ').includes(c)) self.className = `${self.className} ${c}`.trim(); },
      remove: (c: string) => { self.className = self.className.split(' ').filter((x) => x !== c).join(' '); },
      toggle: (c: string, on?: boolean) => {
        const has = self.className.split(' ').includes(c);
        const want = on ?? !has;
        if (want && !has) self.className = `${self.className} ${c}`.trim();
        if (!want && has) self.className = self.className.split(' ').filter((x) => x !== c).join(' ');
      },
      contains: (c: string) => self.className.split(' ').includes(c),
    };
  }

  appendChild(child: StubEl): StubEl {
    this.children.push(child);
    child.parent = this;
    return child;
  }
  remove(): void {
    this.parent?.children.splice(this.parent.children.indexOf(this), 1);
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = v;
  }
  getAttribute(k: string): string | null {
    return this.attrs[k] ?? null;
  }
  addEventListener(type: string, fn: (e: unknown) => void): void {
    (this.listeners[type] ??= []).push(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void): void {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }
  dispatch(type: string, event: unknown = {}): void {
    for (const fn of this.listeners[type] ?? []) fn(event);
  }
  querySelector(pred: string): StubEl | null {
    return this.findAll((e) => e.className.split(' ').includes(pred))[0] ?? null;
  }
  find(pred: (el: StubEl) => boolean): StubEl | null {
    if (pred(this)) return this;
    for (const c of this.children) {
      const hit = c.find(pred);
      if (hit) return hit;
    }
    return null;
  }
  findAll(pred: (el: StubEl) => boolean): StubEl[] {
    const out: StubEl[] = [];
    if (pred(this)) out.push(this);
    for (const c of this.children) out.push(...c.findAll(pred));
    return out;
  }
}

const ARTICLES = [
  {
    id: 'a1',
    subscriptionId: 's1',
    title: 'Unread article one',
    author: '',
    publishedAt: new Date().toISOString(),
    summary: '<p>Excerpt text here</p><img src="https://cdn.example.com/t.jpg">',
    contentUrl: 'p',
    sourceUrl: 'u',
    isRead: false,
    fetchedAt: new Date().toISOString(),
  },
  {
    id: 'a2',
    subscriptionId: 's1',
    title: 'Read article two',
    author: '',
    publishedAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
    summary: '<p>Another excerpt</p>',
    contentUrl: 'p',
    sourceUrl: 'u',
    isRead: true,
    fetchedAt: new Date().toISOString(),
  },
];

let fetchCalls: Array<{ url: string; method?: string }> = [];
let markReadBodies: unknown[] = [];
/** Flip to make the stub return an empty article list (for empty-state tests). */
let emptyArticles = false;

function installDom(): void {
  const doc = {
    createElement: (tag: string) => new StubEl(tag),
    documentElement: {
      _theme: 'light',
      setAttribute(this: { _theme: string }, k: string, v: string) { if (k === 'data-theme') this._theme = v; },
      getAttribute(this: { _theme: string }, k: string) { return k === 'data-theme' ? this._theme : null; },
    },
    querySelector: () => null,
  };

  const stubFetch = (input: RequestInfo | URL, init?: { method?: string; body?: string }) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    fetchCalls.push({ url, method: init?.method });
    if (url.includes('/read')) markReadBodies.push(init?.body ? JSON.parse(init.body) : undefined);

    let payload: unknown = {};
    if (url.startsWith('/api/articles?')) {
      payload = { articles: emptyArticles ? [] : ARTICLES, truncated: true, limit: 20, offset: 0 };
    } else if (url.startsWith('/api/subscriptions')) {
      payload = { subscriptions: [{ id: 's1', url: 'https://example.com/feed.xml', title: 'Example Feed', categoryId: 'c1' }] };
    } else if (url.startsWith('/api/categories')) {
      payload = { categories: [{ id: 'c1', name: 'French', order: 0 }] };
    }

    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    });
  };

  (globalThis as unknown as { document: typeof doc }).document = doc;
  (globalThis as unknown as { window: unknown }).window = {
    matchMedia: () => ({ matches: false }),
    location: { hash: '' },
    fetch: stubFetch,
  };
  // The API client calls the global fetch directly (not window.fetch)
  (globalThis as unknown as { fetch: typeof stubFetch }).fetch = stubFetch;
  (globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  };
  (globalThis as unknown as { Request: unknown }).Request = class {
    url: string;
    constructor(url: string) { this.url = url; }
  };
}

/** Let an async reload (fetch → transform → render) actually finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe('MobileArticleList', () => {
  beforeEach(() => {
    vi.resetModules();
    fetchCalls = [];
    markReadBodies = [];
    emptyArticles = false;
    installDom();
  });

  it('renders clear text filters and only two named top actions', async () => {
    const { MobileArticleList } = await import('../../../src/client/components/mobile/MobileArticleList');
    const list = new MobileArticleList({ container: new StubEl('div') as unknown as HTMLElement }); await list.init();
    const el = list.getElement() as unknown as StubEl;
    expect(el.findAll(e => e.className.includes('mobile-articles__icon-btn')).length).toBe(2);
    expect(el.findAll(e => ['未读','全部','最近阅读'].includes(e.textContent)).length).toBe(3);
    list.destroy();
  });
  it('labels RSS refresh and layout distinctly, without duplicate article navigation', async () => {
    const { MobileArticleList } = await import('../../../src/client/components/mobile/MobileArticleList');
    const list = new MobileArticleList({ container: new StubEl('div') as unknown as HTMLElement }); await list.init();
    const el = list.getElement() as unknown as StubEl;
    expect(el.find(e => e.attrs['aria-label'] === '同步最新文章列表')).not.toBeNull();
    expect(el.find(e => e.className === 'mobile-articles__tab')).toBeNull(); list.destroy();
  });
  it('defaults to unread-only and switches the actual query with text filters', async () => {
    const { MobileArticleList } = await import('../../../src/client/components/mobile/MobileArticleList');
    const list = new MobileArticleList({ container: new StubEl('div') as unknown as HTMLElement }); await list.init();
    const el = list.getElement() as unknown as StubEl;
    expect(el.find(e => e.textContent === '未读')?.attrs['aria-pressed']).toBe('true');
    el.find(e => e.textContent === '全部')!.dispatch('click'); await settle();
    expect(el.find(e => e.textContent === '全部')?.attrs['aria-pressed']).toBe('true');
    expect(fetchCalls.some(c => c.url === '/api/articles?limit=20&offset=0')).toBe(true);
    el.find(e => e.textContent === '未读')!.dispatch('click'); await settle();
    expect(el.find(e => e.textContent === '未读')?.attrs['aria-pressed']).toBe('true'); list.destroy();
  });
  it('distinguishes a successful empty unread list from an empty full list', async () => {
    emptyArticles = true;
    const { MobileArticleList } = await import('../../../src/client/components/mobile/MobileArticleList');
    const list = new MobileArticleList({ container: new StubEl('div') as unknown as HTMLElement }); await list.init();
    const el = list.getElement() as unknown as StubEl;
    expect(el.find(e => e.className === 'mobile-articles__empty')?.textContent).toBe('No unread articles');
    el.find(e => e.textContent === '全部')!.dispatch('click'); await settle();
    expect(el.find(e => e.className === 'mobile-articles__empty')?.textContent).toBe('No articles yet'); list.destroy();
  });
  it('keeps theme and mark-all-read out of the primary mobile toolbar', async () => {
    const { MobileArticleList } = await import('../../../src/client/components/mobile/MobileArticleList');
    const list = new MobileArticleList({ container: new StubEl('div') as unknown as HTMLElement }); await list.init();
    const el = list.getElement() as unknown as StubEl;
    expect(el.find(e => e.attrs['aria-label'] === 'Theme')).toBeNull();
    expect(el.find(e => e.attrs['aria-label'] === 'Mark all read')).toBeNull(); list.destroy();
  });

  it('renders one card per article with source meta, title and excerpt', async () => {
    const { MobileArticleList } = await import('../../../src/client/components/mobile/MobileArticleList');
    const host = new StubEl('div');
    const list = new MobileArticleList({ container: host as unknown as HTMLElement });
    await list.init();

    const el = list.getElement() as unknown as StubEl;
    const cards = el.findAll((e) => e.className.split(' ').includes('mobile-article-card'));
    expect(cards.length).toBe(2);

    const titles = cards.map((c) => c.find((e) => e.className.includes('mobile-article-card__title'))?.textContent);
    expect(titles).toEqual(['Unread article one', 'Read article two']);

    // Read article is de-emphasized via a `read` class
    expect(cards[0]!.className).not.toContain('read');
    expect(cards[1]!.className).toContain('read');

    list.destroy();
  });

  it('shows an unread dot only on unread cards', async () => {
    const { MobileArticleList } = await import('../../../src/client/components/mobile/MobileArticleList');
    const host = new StubEl('div');
    const list = new MobileArticleList({ container: host as unknown as HTMLElement });
    await list.init();

    const el = list.getElement() as unknown as StubEl;
    const cards = el.findAll((e) => e.className.split(' ').includes('mobile-article-card'));

    expect(cards[0]!.find((e) => e.className.includes('mobile-article-card__dot'))).not.toBeNull();
    expect(cards[1]!.find((e) => e.className.includes('mobile-article-card__dot'))).toBeNull();

    list.destroy();
  });

  it('renders a thumbnail only when the summary contains an image', async () => {
    const { MobileArticleList } = await import('../../../src/client/components/mobile/MobileArticleList');
    const host = new StubEl('div');
    const list = new MobileArticleList({ container: host as unknown as HTMLElement });
    await list.init();

    const el = list.getElement() as unknown as StubEl;
    const cards = el.findAll((e) => e.className.split(' ').includes('mobile-article-card'));

    expect(cards[0]!.find((e) => e.className.includes('mobile-article-card__thumb'))).not.toBeNull();
    expect(cards[1]!.find((e) => e.className.includes('mobile-article-card__thumb'))).toBeNull();

    list.destroy();
  });

  it('hands the tap to the reader without marking read itself', async () => {
    const selected: string[] = [];
    const { MobileArticleList } = await import('../../../src/client/components/mobile/MobileArticleList');
    const host = new StubEl('div');
    const list = new MobileArticleList({
      container: host as unknown as HTMLElement,
      onSelect: (id) => selected.push(id),
    });
    await list.init();

    const el = list.getElement() as unknown as StubEl;
    const firstCard = el.findAll((e) => e.className.split(' ').includes('mobile-article-card'))[0]!;
    firstCard.dispatch('click');

    expect(selected).toEqual(['a1']);

    // The list must NOT mark read: selecting navigates away and destroys it, so
    // a local write is discarded — and `ArticleView` already owns marking read
    // once the article has actually loaded. Doing it here too fired the endpoint
    // twice, and consumed the article even when loading then failed.
    expect(fetchCalls.find((c) => c.url === '/api/articles/a1/read')).toBeUndefined();
    expect(markReadBodies).toEqual([]);

    list.destroy();
  });

  it('exposes loaded article ids for reader navigation', async () => {
    const { MobileArticleList } = await import('../../../src/client/components/mobile/MobileArticleList');
    const host = new StubEl('div');
    const list = new MobileArticleList({ container: host as unknown as HTMLElement });
    await list.init();

    expect(fetchCalls.map((c) => c.url)).toContain('/api/articles?unread=true&limit=20&offset=0');
    expect(list.getArticleIds()).toEqual(['a1', 'a2']);

    list.destroy();
  });
  it('offers all articles, shared categories and feeds in the mobile filter menu', async () => {
    const { MobileArticleList } = await import('../../../src/client/components/mobile/MobileArticleList');
    const list = new MobileArticleList({ container: new StubEl('div') as unknown as HTMLElement, categoryId: 'c1' });
    await list.init();
    const el = list.getElement() as unknown as StubEl;
    const select = el.find((e) => e.tagName === 'SELECT')!;
    expect(select.value).toBe('cat:c1');
    expect(select.findAll((e) => e.tagName === 'OPTION').map((e) => e.value)).toEqual(['', 'cat:c1', 'feed:s1']);
    expect(fetchCalls.some((c) => c.url.includes('categoryId=c1'))).toBe(true);
    select.value = 'feed:s1';
    select.dispatch('change');
    expect(window.location.hash).toBe('#/articles?subscription=s1');
    select.value = '';
    select.dispatch('change');
    expect(window.location.hash).toBe('#/articles');
    list.destroy();
  });

  it('shows the selected feed and requests the same subscription filter as desktop', async () => {
    const { MobileArticleList } = await import('../../../src/client/components/mobile/MobileArticleList');
    const list = new MobileArticleList({ container: new StubEl('div') as unknown as HTMLElement, feedId: 's1' });
    await list.init();
    const select = (list.getElement() as unknown as StubEl).find((e) => e.tagName === 'SELECT')!;
    expect(select.value).toBe('feed:s1');
    expect(fetchCalls.some((c) => c.url.includes('subscriptionId=s1'))).toBe(true);
    list.destroy();
  });

  it('switches columns without reloading data or changing filters, and remembers the choice locally', async () => {
    const stored = new Map<string, string>();
    Object.assign(localStorage, { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) });
    const { MobileArticleList } = await import('../../../src/client/components/mobile/MobileArticleList');
    const { t } = await import('../../../src/client/services/i18n');
    const list = new MobileArticleList({ container: new StubEl('div') as unknown as HTMLElement, feedId: 's1' });
    await list.init();
    const el = list.getElement() as unknown as StubEl;
    const cards = el.find(e => e.className === 'mobile-articles__list')!;
    const toggle = el.find(e => e.attrs['aria-label'] === t('layout_toggle'))!;
    const before = fetchCalls.length, ids = list.getArticleIds();
    expect(cards.className).not.toContain('article-grid');
    toggle.dispatch('click'); expect(cards.className).toContain('article-grid');
    expect(stored.get('cfrss.mobile_columns')).toBe('2'); expect(fetchCalls.length).toBe(before); expect(list.getArticleIds()).toEqual(ids);
    expect(el.find(e => e.tagName === 'SELECT')?.value).toBe('feed:s1');
    list.destroy();
    const second = new MobileArticleList({ container: new StubEl('div') as unknown as HTMLElement }); await second.init();
    expect((second.getElement() as unknown as StubEl).find(e => e.className.includes('article-grid'))).not.toBeNull(); second.destroy();
  });

  it('keeps paginated loading available in compact grids, preserving offset and loaded article order', async () => {
    const originalFetch = globalThis.fetch;
    const offsets: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (!path.startsWith('/api/articles?')) return originalFetch(input, init);
      const offset = Number(new URL(path, 'https://example.com').searchParams.get('offset') ?? 0);
      offsets.push(offset);
      const size = offset === 0 ? 20 : 3;
      return Response.json({ articles: Array.from({ length: size }, (_, i) => ({ ...ARTICLES[0], id: `page-${offset + i}` })), truncated: false });
    }));
    const { MobileArticleList } = await import('../../../src/client/components/mobile/MobileArticleList');
    const list = new MobileArticleList({ container: new StubEl('div') as unknown as HTMLElement }); await list.init();
    const el = list.getElement() as unknown as StubEl;
    expect(list.getArticleIds()).toHaveLength(20);
    el.find(e => e.className === 'mobile-articles__more')!.dispatch('click'); await settle();
    expect(offsets).toEqual([0, 20]); expect(list.getArticleIds()).toHaveLength(23);
    expect(list.getArticleIds()[20]).toBe('page-20'); expect(el.find(e => e.className === 'mobile-articles__more')).toBeNull();
    list.destroy(); vi.unstubAllGlobals();
  });

});

it('restores the same filtered page and scroll position on return without another article request',async()=>{
 vi.resetModules();fetchCalls=[];emptyArticles=false;installDom();
 const {MobileArticleList}=await import('../../../src/client/components/mobile/MobileArticleList');
 const first=new MobileArticleList({container:new StubEl('div') as unknown as HTMLElement,feedId:'s1'});await first.init();
 const firstEl=first.getElement() as unknown as StubEl;
 const scroller=firstEl.find(el=>el.className==='mobile-articles__scroll') as unknown as HTMLElement;scroller.scrollTop=321;
 const ids=first.getArticleIds(), before=fetchCalls.filter(c=>c.url.startsWith('/api/articles?')).length;first.destroy();
 const second=new MobileArticleList({container:new StubEl('div') as unknown as HTMLElement,feedId:'s1'});await second.init();
 expect(second.getArticleIds()).toEqual(ids);expect(fetchCalls.filter(c=>c.url.startsWith('/api/articles?')).length).toBe(before);
 expect(((second.getElement() as unknown as StubEl).find(el=>el.className==='mobile-articles__scroll') as unknown as HTMLElement).scrollTop).toBe(321);second.destroy();
});
it('retains loaded cards and explains refresh failure rather than showing an empty unread list',async()=>{
 vi.resetModules();fetchCalls=[];emptyArticles=false;installDom();
 const {MobileArticleList}=await import('../../../src/client/components/mobile/MobileArticleList');const list=new MobileArticleList({container:new StubEl('div') as unknown as HTMLElement});await list.init();
 const root=list.getElement() as unknown as StubEl, refresh=root.find(el=>el.attrs['aria-label']==='同步最新文章列表')!;
 expect((refresh as unknown as HTMLButtonElement).disabled).toBe(false);
 const failing=vi.fn().mockRejectedValue(new TypeError('Offline'));Object.assign(globalThis,{fetch:failing});refresh.dispatch('click');refresh.dispatch('click');await settle();
 expect(list.getArticleIds()).toEqual(['a1','a2']);expect(root.find(el=>el.className==='mobile-articles__empty')).toBeNull();
 expect(root.findAll(el=>el.attrs.role==='status').some(el=>el.textContent.includes('已有内容已保留'))).toBe(true);expect(failing).toHaveBeenCalledTimes(2);list.destroy();
});

it('syncs the current server list from the top button without an RSS POST, and puts RSS in secondary actions',async()=>{
 vi.resetModules();fetchCalls=[];emptyArticles=false;installDom();
 const {MobileArticleList}=await import('../../../src/client/components/mobile/MobileArticleList');
 const list=new MobileArticleList({container:new StubEl('div') as unknown as HTMLElement});await list.init();
 const root=list.getElement() as unknown as StubEl;fetchCalls=[];
 root.find(el=>el.attrs['aria-label']==='同步最新文章列表')!.dispatch('click');await settle();
 expect(fetchCalls.some(call=>call.url.startsWith('/api/articles?'))).toBe(true);
 expect(fetchCalls.some(call=>call.method==='POST')).toBe(false);
 const grab=root.find(el=>el.textContent==='抓取全部 RSS 订阅源')!;expect(grab.parent?.tagName).toBe('DETAILS');
 expect(root.find(el=>el.attrs.role==='status')?.textContent).toContain('没有新文章');list.destroy();
});
