import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TestElement, installTestDom, settleDom } from '../helpers/dom';
import { DiscoverView } from '../../../src/client/components/digest/DiscoverView';
import { DailyDigestCard } from '../../../src/client/components/digest/DailyDigestCard';
import { setLanguage } from '../../../src/client/services/i18n';
beforeEach(() => { installTestDom(); setLanguage('zh'); });
afterEach(() => vi.unstubAllGlobals());
async function settle() { await settleDom(); await new Promise(r => setTimeout(r, 0)); await settleDom(); }
it('defaults to random reading, remembers session exclusions, only generates digest after a click', async () => {
  let batch = 0;
  const fetch = vi.fn(async (path: string) => path === '/api/discover' ? Response.json({ articles: [{ id: `discovery-${batch++}`, title: '真实标题', feedTitle: '来源', isRead: false }] })
    : path === '/api/llm/digest' ? Response.json({ digest: null })
    : Response.json({ digest: { date: '2026-11-28', content: '中文简报', articleCount: 1 } }));
  vi.stubGlobal('fetch', fetch);
  const root = new TestElement('main'); const view = new DiscoverView(root as unknown as HTMLElement); await view.init();
  expect(root.all().some(el => el.className === 'discover-grid')).toBe(true);
  expect(fetch.mock.calls.map(c => c[0])).toEqual(['/api/discover']);
  root.all().find(el => el.textContent === '换一批')!.fire('click'); await settle();
  const options = (fetch.mock.calls[1] as unknown as [string, RequestInit])[1]; expect(JSON.parse(options.body as string).exclude).toContain('discovery-0');
  root.all().find(el => el.tagName === 'BUTTON' && el.textContent === '每日简报')!.fire('click'); await settle();
  expect(fetch.mock.calls.some(c => c[0] === '/api/llm/digest/generate')).toBe(false);
  root.all().find(el => el.tagName === 'BUTTON' && el.textContent === '生成每日简报')!.fire('click'); await settle();
  expect(fetch.mock.calls.filter(c => c[0] === '/api/llm/digest/generate')).toHaveLength(1); view.destroy();
});
it('reads valid cached digest without generating, and cache/network failure never auto-generates', async () => {
  for (const fail of [false, true]) {
    const fetch = fail ? vi.fn().mockRejectedValue(new Error('offline')) : vi.fn().mockResolvedValue(Response.json({ digest: { content: '已缓存', articleCount: 1 } }));
    vi.stubGlobal('fetch', fetch);
    const card = new DailyDigestCard(new TestElement('main') as unknown as HTMLElement); await card.init();
    expect(fetch).toHaveBeenCalledTimes(1); expect(String(fetch.mock.calls[0][0])).toBe('/api/llm/digest'); card.destroy();
  }
});
it('leaving discovery cancels pending requests without generating or marking read', async () => {
  let signal: AbortSignal | undefined;
  vi.stubGlobal('fetch', vi.fn((_path, init) => { signal = init.signal; return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')))); }));
  const view = new DiscoverView(new TestElement('main') as unknown as HTMLElement);
  const pending = view.init(); view.destroy(); await pending; expect(signal?.aborted).toBe(true);
});
