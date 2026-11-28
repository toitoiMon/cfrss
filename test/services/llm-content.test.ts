import { it, expect, afterEach, vi } from 'vitest';
import { translateHtml, outputBudget, stripCodeFence } from '../../src/services/llm-content';
const config = { baseUrl: 'https://llm.example/v1', apiKey: 'offline-test', modelName: 'compatible-model' };
function response(value: unknown, finish = 'stop') {
  return Response.json({ choices: [{ message: { content: JSON.stringify(value) }, finish_reason: finish }] });
}
afterEach(() => vi.unstubAllGlobals());
it('translates a long article sequentially, preserving all markup, images, links, order and text', async () => {
  let active = 0, peak = 0;
  const fetch = vi.fn(async (_url, init) => {
    active++; peak = Math.max(active, peak);
    const body = JSON.parse(init.body);
    const input: string[] = JSON.parse(body.messages[1].content);
    expect(input.join('').length).toBeLessThanOrEqual(2400);
    expect(body.max_tokens).toBeGreaterThan(256); expect(body.max_tokens).toBeLessThanOrEqual(8192);
    active--; return response(input.map(text => '译' + text));
  }); vi.stubGlobal('fetch', fetch);
  const paragraphs = Array.from({ length: 10 }, (_, i) => `<p>Section ${i}: ${'Bonjour été. '.repeat(50)}<a href="https://example.com/a_(b)?x=1&amp;y=2">link ${i}</a></p>`).join('');
  const original = `<article><h1>Title</h1><ul><li>First</li><li>Second</li></ul><img src="https://example.com/image.jpg" alt="photo">${paragraphs}<p>THE END</p></article>`;
  const progress = vi.fn(); const result = await translateHtml(original, 'Simplified Chinese', config, progress);
  expect(fetch.mock.calls.length).toBeGreaterThan(1); expect(peak).toBe(1);
  expect(result).toContain('<h1>译Title</h1>'); expect(result).toContain('<li>译Second</li>');
  expect(result).toContain('src="https://example.com/image.jpg"'); expect(result).toContain('alt="photo"');
  expect(result).toContain('href="https://example.com/a_(b)?x=1&amp;y=2"'); expect(result).toContain('译THE END');
  for (let i = 0; i < 10; i++) { expect(result).toContain(`译Section ${i}:`); expect(result).toContain(`译link ${i}`); }
  expect(result.indexOf('Section 0')).toBeLessThan(result.indexOf('Section 9'));
  expect(progress).toHaveBeenCalledTimes(fetch.mock.calls.length);
});
it('splits a single huge paragraph without losing characters or Unicode', async () => {
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => response(JSON.parse(JSON.parse(init.body).messages[1].content))));
  const text = 'été😊'.repeat(1500);
  expect(await translateHtml(`<p>${text}</p>`, 'French', config)).toBe(`<p>${text}</p>`);
});
it('handles entities and > in attributes with the native Workers HTML parser', async () => {
  const fetch = vi.fn(async (_url, init) => {
    const texts = JSON.parse(JSON.parse(init.body).messages[1].content);
    expect(texts).toEqual(['A & B < C', 'link']); return response(['甲 & 乙 < 丙', '链接']);
  }); vi.stubGlobal('fetch', fetch);
  const result = await translateHtml('<p title="x > y">A &amp; B &lt; C<a href="https://example.com">link</a></p>', 'Chinese', config);
  expect(result).toContain('甲 &amp; 乙 &lt; 丙'); expect(result).toContain('title="x > y"');
});
it('escapes model HTML as text; strips unsafe source elements/attributes', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => response(['<img src=x onerror=alert(1)>'])));
  const result = await translateHtml('<p onclick="bad()">hello<script>bad()</script></p>', 'Chinese', config);
  expect(result).toContain('&lt;img'); expect(result).not.toContain('<script'); expect(result).not.toContain('onclick='); expect(result).not.toContain('<img');
});
it('rejects missing, merged, empty or invalid translation items', async () => {
  for (const value of [[], ['one'], ['one', ''], { invalid: true }, ['one', null]]) {
    vi.stubGlobal('fetch', vi.fn(async () => response(value)));
    await expect(translateHtml('<p>one</p><p>two</p>', 'Chinese', config)).rejects.toThrow('LLM_INVALID_FORMAT');
  }
});
it('aborts further batches when a middle batch is truncated', async () => {
  const fetch = vi.fn(async () => response(['partial'], 'length')); vi.stubGlobal('fetch', fetch);
  await expect(translateHtml('<p>' + 'long text. '.repeat(700) + '</p>', 'Chinese', config)).rejects.toThrow('LLM_OUTPUT_TRUNCATED');
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('rejects excess input before spending quota and uses bounded length-based budgets', async () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
  await expect(translateHtml('<p>' + 'a'.repeat(48001) + '</p>', 'Chinese', config)).rejects.toThrow('LLM_ARTICLE_TOO_LONG');
  expect(fetch).not.toHaveBeenCalled(); expect(outputBudget(50)).toBeLessThan(outputBudget(2000)); expect(outputBudget(100000)).toBe(8192);
});
it('strips only an enclosing code fence, keeping literal backticks inside content', () => {
  expect(stripCodeFence('```html\n<p>ok `code`</p>\n```')).toBe('<p>ok `code`</p>');
  expect(stripCodeFence('```json\n["bonjour"]\n```')).toBe('["bonjour"]');
});
