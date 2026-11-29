import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ArticleTranslation } from '../../../src/client/components/llm/LegacyArticleTranslation';
import { TestElement, installTestDom, settleDom } from '../helpers/dom';
import { setLanguage } from '../../../src/client/services/i18n';
beforeEach(() => {
  installTestDom(); setLanguage('zh');
  vi.stubGlobal('document', { createElement: (tag: string) => Object.assign(new TestElement(tag), { style: {} }) });
});
afterEach(() => vi.unstubAllGlobals());
it('preserves all three reading modes, target selection and explicit force regeneration', async () => {
  const storage = new Map([['cfrss.translate_target', 'fr']]);
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  const fetch = vi.fn(async (_path: string, _init: RequestInit) => Response.json({ cached: true, content: '<p>完整译文</p>' })); vi.stubGlobal('fetch', fetch);
  const root = new TestElement('section'); const onOriginal = vi.fn();
  const component = new ArticleTranslation({ container: root as unknown as HTMLElement, articleId: 'one', originalContent: '<p>Original</p>', onShowOriginal: onOriginal });
  await component.start();
  expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toMatchObject({ targetLanguage: 'fr', force: false });
  for (const mode of ['dual', 'side-by-side', 'replace'] as const) {
    component.setDisplayMode(mode); expect(component.getDisplayMode()).toBe(mode);
    const panel = root.all().find(el => el.className === `translation-content translation-${mode}`)!;
    expect(panel.innerHTML).toContain('完整译文');
    if (mode === 'replace') expect(panel.innerHTML).not.toContain('<p>Original</p>');
    else expect(panel.innerHTML).toContain('<p>Original</p>');
  }
  root.all().find(el => el.className === 'translation-regenerate-btn')!.fire('click'); await settleDom(); await new Promise(r => setTimeout(r, 0));
  expect(JSON.parse(fetch.mock.calls[1][1].body as string).force).toBe(true);
  component.setTargetLanguage('ja'); await settleDom(); await new Promise(r => setTimeout(r, 0));
  expect(JSON.parse(fetch.mock.calls[2][1].body as string)).toMatchObject({ targetLanguage: 'ja', force: false });
  expect(storage.get('cfrss.translate_target')).toBe('ja'); expect(storage.get('cfrss.translate_mode')).toBe('replace');
  root.all().find(el => el.className === 'translation-original-btn')!.fire('click'); expect(onOriginal).toHaveBeenCalledTimes(1);
});
