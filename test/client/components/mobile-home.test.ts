import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestElement, installTestDom, settleDom } from '../helpers/dom';
const mounted = vi.hoisted(() => ({ lists: [] as Array<Record<string, unknown>>, digests: 0 }));
vi.mock('../../../src/client/components/mobile/MobileArticleList', () => ({
  MobileArticleList: class {
    constructor(options: Record<string, unknown>) { mounted.lists.push(options); }
    async init() {}
    destroy() {}
    getArticleIds() { return ['one']; }
  },
}));
vi.mock('../../../src/client/components/digest/DailyDigestCard', () => ({
  DailyDigestCard: class { constructor() { mounted.digests++; } async init() {} destroy() {} },
}));
import { RouteView } from '../../../src/client/components/route-view';

beforeEach(() => { vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ articles: [] }))); installTestDom(); mounted.lists = []; mounted.digests = 0; });
describe('mobile default route', () => {
  it('opens the article list on home without mounting or requesting AI digest', async () => {
    const view = new RouteView(new TestElement('main') as unknown as HTMLElement, { path: 'home', query: {}, params: {} });
    await settleDom();
    expect(mounted.lists).toHaveLength(1);
    expect(mounted.digests).toBe(0);
    view.destroy();
  });
  it('preserves the same category filter in list and selected-article URLs', async () => {
    const view = new RouteView(new TestElement('main') as unknown as HTMLElement, { path: 'articles', query: { category: 'fr & 1' }, params: {} });
    await settleDom();
    expect(mounted.lists[0].categoryId).toBe('fr & 1');
    (mounted.lists[0].onSelect as (id: string) => void)('one');
    expect(window.location.hash).toBe('#/articles/one?category=fr+%26+1');
    view.destroy();
  });
  it('defaults the discovery route to random reading without mounting AI digest', async () => {
    const view = new RouteView(new TestElement('main') as unknown as HTMLElement, { path: 'digest', query: {}, params: {} });
    await settleDom();
    expect(mounted.digests).toBe(0);
    expect(mounted.lists).toHaveLength(0);
    view.destroy();
  });
});
