import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { TestElement, installTestDom, settleDom } from '../helpers/dom';

vi.mock('../../../src/client/services/api', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/client/services/api')>(),
  getEudicCategories: vi.fn(), getEudicWord: vi.fn(), getEudicWords: vi.fn(), addEudicWord: vi.fn(),
}));
import { ApiError, getEudicCategories, getEudicWord, getEudicWords, addEudicWord } from '../../../src/client/services/api';
import { EudicPanel } from '../../../src/client/components/article/EudicPanel';

let host: TestElement;
function button(text: string): TestElement { return host.find((el) => el.tagName === 'BUTTON' && el.textContent === text)!; }
function status(): string { return host.find((el) => el.attrs.role === 'status')!.textContent; }
beforeEach(() => { installTestDom(); host = new TestElement('div'); vi.clearAllMocks(); });
afterEach(() => vi.unstubAllGlobals());
async function panel() {
  const panel = new EudicPanel(host as unknown as HTMLElement, { word: 'éclair', contextLine: 'Un éclair.' });
  vi.mocked(getEudicCategories).mockResolvedValue([{ id: '123', name: '<img onerror=bad()>', language: 'fr' }]);
  button('Load study lists').fire('click'); await settleDom();
  host.find((el) => el.tagName === 'SELECT')!.value = '123';
  return panel;
}
describe('French study-list panel', () => {
  it('does not request an account on mount; preserves editable reading context', () => {
    new EudicPanel(host as unknown as HTMLElement, { word: 'éclair', contextLine: 'Un éclair.' });
    expect(getEudicCategories).not.toHaveBeenCalled();
    expect(getEudicWord).not.toHaveBeenCalled();
    expect(host.find((el) => el.tagName === 'TEXTAREA')!.value).toBe('Un éclair.');
  });
  it('uses explicit category selection and sends one word plus the original sentence', async () => {
    const p = await panel();
    vi.mocked(addEudicWord).mockResolvedValue({ status: 'added', word: null });
    button('Save word and sentence').fire('click'); await settleDom();
    expect(addEudicWord).toHaveBeenCalledExactlyOnceWith({ word: 'éclair', categoryId: '123', contextLine: 'Un éclair.' });
    expect(status()).toContain('saved');
    p.destroy();
  });
  it('renders untrusted category names and saved context as text, without changing the input', async () => {
    await panel();
    const category = host.find((el) => el.tagName === 'OPTION' && el.value === '123')!;
    expect(category.textContent).toContain('<img');
    expect(category.innerHTML).toBe('');
    vi.mocked(getEudicWord).mockResolvedValue({ word: 'éclair', context_line: '<script>not HTML</script>' });
    button('Find saved word').fire('click'); await settleDom();
    expect(host.find((el) => el.className === 'eudic-panel__results')!.textContent).toContain('<script>');
    expect(host.find((el) => el.tagName === 'TEXTAREA')!.value).toBe('Un éclair.');
  });
  it('reports duplicates without claiming the requested new context was written', async () => {
    await panel();
    vi.mocked(addEudicWord).mockResolvedValue({ status: 'duplicate', word: { word: 'éclair', context_line: 'Old context' } });
    button('Save word and sentence').fire('click'); await settleDom();
    expect(status()).toContain('unchanged');
  });
  it('requires a manual lookup after an uncertain write, with no automatic retry', async () => {
    await panel();
    vi.mocked(addEudicWord).mockRejectedValue(new ApiError(502, { code: 'EUDIC_WRITE_UNCERTAIN', message: 'Uncertain', retryable: false }));
    button('Save word and sentence').fire('click'); await settleDom();
    expect(button('Save word and sentence').disabled).toBe(true);
    expect(getEudicWord).not.toHaveBeenCalled();
    vi.mocked(getEudicWord).mockResolvedValue(null);
    button('Find saved word').fire('click'); await settleDom();
    expect(button('Save word and sentence').disabled).toBe(false);
    expect(addEudicWord).toHaveBeenCalledOnce();
  });
  it('honors cooldown and does not send another request on repeated clicks', async () => {
    await panel();
    vi.mocked(getEudicWord).mockRejectedValue(new ApiError(429, { code: 'EUDIC_RATE_LIMITED', message: 'Wait', retryable: false, details: { retryAfter: 120 } }));
    button('Find saved word').fire('click'); await settleDom();
    button('Find saved word').fire('click'); await settleDom();
    expect(getEudicWord).toHaveBeenCalledOnce();
    expect(status()).toContain('Seconds remaining');
  });
  it('browses one page per click without polling', async () => {
    await panel();
    vi.mocked(getEudicWords).mockResolvedValue(Array.from({ length: 20 }, (_, i) => ({ word: `mot${i}` })));
    button('Browse this study list').fire('click'); await settleDom();
    expect(getEudicWords).toHaveBeenCalledExactlyOnceWith('123', 0);
    expect(button('Next page').disabled).toBe(false);
    vi.mocked(getEudicWords).mockResolvedValue([]);
    button('Next page').fire('click'); await settleDom();
    expect(getEudicWords).toHaveBeenLastCalledWith('123', 1);
    expect(button('Next page').disabled).toBe(true);
  });
  it('ignores metadata responses after the panel was closed', async () => {
    const panel = new EudicPanel(host as unknown as HTMLElement, { word: '', contextLine: '' });
    let resolve!: (value: []) => void;
    vi.mocked(getEudicCategories).mockReturnValue(new Promise((r) => { resolve = r; }));
    button('Load study lists').fire('click');
    panel.destroy(); resolve([]); await settleDom();
    expect(host.children).toHaveLength(0);
  });
});
