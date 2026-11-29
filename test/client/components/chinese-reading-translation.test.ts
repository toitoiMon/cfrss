import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { TestElement, installTestDom, settleDom } from '../helpers/dom';
vi.mock('../../../src/client/services/api', async (original) => ({ ...await original<typeof import('../../../src/client/services/api')>(), translateReadingSegments: vi.fn() }));
vi.mock('../../../src/client/services/paragraph-translation', async (original) => ({ ...await original<typeof import('../../../src/client/services/paragraph-translation')>(), readingSegments: vi.fn() }));
import { translateReadingSegments } from '../../../src/client/services/api';
import { readingSegments } from '../../../src/client/services/paragraph-translation';
import { ArticleTranslation } from '../../../src/client/components/llm/ArticleTranslation';
import { openReaderSession, resetReaderSession, saveReaderValue, readerValues } from '../../../src/client/services/reader-cache';
let root: TestElement, body: TestElement, slot: TestElement;
beforeEach(async () => {
    installTestDom();
    const storage = new Map();
    vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) });
    await resetReaderSession();
    await openReaderSession();
    await saveReaderValue('bodies', 'a', { htmlContent: 'Source' });
    vi.resetAllMocks();
    root = new TestElement('article');
    body = new TestElement('div');
    slot = new TestElement('section');
    root.appendChild(slot);
    root.appendChild(body);
    const p1 = new TestElement('p', 'First original.'), p2 = new TestElement('p', 'Second original.');
    body.appendChild(p1);
    body.appendChild(p2);
    vi.mocked(readingSegments).mockReturnValue([{ text: 'a'.repeat(1500), target: p1 as unknown as HTMLElement }, { text: 'b'.repeat(1500), target: p2 as unknown as HTMLElement }]);
});
afterEach(async () => { await resetReaderSession(); vi.unstubAllGlobals(); });
function component() { return new ArticleTranslation({ container: slot as unknown as HTMLElement, sourceBody: body as unknown as HTMLElement, articleId: 'a', originalContent: 'unused', onShowOriginal: () => { } }); }
it('shows completed paragraphs progressively with original text intact and caches only the complete result', async () => {
    let finish!: (value: {
        texts: string[];
        complete: boolean;
        cached: boolean;
        scope: string;
    }) => void;
    vi.mocked(translateReadingSegments).mockResolvedValueOnce({ texts: ['第一段'], complete: true, cached: false, scope: 'full' }).mockImplementationOnce(() => new Promise(r => finish = r));
    const view = component(), pending = view.start();
    for (let i = 0; i < 60 && !finish; i++)
        await new Promise(r => setTimeout(r, 0));
    expect(body.textContent).toContain('First original.第一段');
    expect(body.textContent).toContain('Second original.');
    expect(await readerValues('translations')).toHaveLength(0);
    finish({ texts: ['第二段'], complete: true, cached: false, scope: 'full' });
    await pending;
    expect(body.textContent).toContain('Second original.第二段');
    expect(await readerValues('translations')).toHaveLength(1);
    expect(slot.textContent).toContain('全文');
    view.destroy();
    expect(body.textContent).toBe('First original.Second original.');
});
it('keeps partial paragraphs visible after failure without labeling/caching the whole article as done', async () => {
    vi.mocked(translateReadingSegments).mockResolvedValueOnce({ texts: ['第一段'], complete: true, cached: false, scope: 'full' }).mockRejectedValueOnce(new Error('MT_CONNECTION_INTERRUPTED'));
    await component().start();
    expect(body.textContent).toContain('第一段');
    expect(body.textContent).toContain('Second original.');
    expect(slot.textContent).toContain('部分');
    expect(await readerValues('translations')).toHaveLength(0);
});
it('restores an exact successful translation offline with zero further API calls', async () => {
    vi.mocked(translateReadingSegments).mockResolvedValue({ texts: ['<script>as text</script>'], complete: true, cached: false, scope: 'full' });
    const first = component();
    await first.start();
    first.destroy();
    vi.mocked(translateReadingSegments).mockClear();
    await component().start();
    expect(translateReadingSegments).not.toHaveBeenCalled();
    expect(body.textContent).toContain('<script>as text</script>');
    expect(slot.textContent).toContain('本地缓存');
});
it('rejects mismatched paragraph counts and does not send requests after a planning limit rejection', async () => {
    vi.mocked(translateReadingSegments).mockResolvedValue({ texts: [], complete: true, cached: false, scope: 'full' });
    await component().start();
    expect(await readerValues('translations')).toHaveLength(0);
    vi.mocked(translateReadingSegments).mockClear();
    vi.mocked(readingSegments).mockImplementation(() => { throw new Error('MT_ARTICLE_TOO_LONG'); });
    await component().start();
    expect(translateReadingSegments).not.toHaveBeenCalled();
    expect(slot.textContent).toContain('文章过长');
});
