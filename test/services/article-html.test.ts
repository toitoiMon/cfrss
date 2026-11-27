import { describe, expect, it } from 'vitest';
import { sanitizeArticleHtml, safeHttpUrl } from '../../src/services/article-html';

describe('article HTML trust boundary', () => {
  it('keeps readable paragraphs, lists, tables and images, resolving relative URLs', async () => {
    const html = await sanitizeArticleHtml('<h2>Title</h2><p>Text <em>emphasis</em></p><ul><li>One</li></ul><table><tr><td>Cell</td></tr></table><img src="/a.png" alt="A"><a href="../b">Link</a>', 'https://example.com/posts/a');
    expect(html).toContain('<p>Text <em>emphasis</em></p>');
    expect(html).toContain('<td>Cell</td>');
    expect(html).toContain('src="https://example.com/a.png"');
    expect(html).toContain('href="https://example.com/b"');
  });

  it('removes active tags, event/style attributes, clobbering IDs and unsafe URLs', async () => {
    const html = await sanitizeArticleHtml('<script>alert(1)</script><style>body{display:none}</style><iframe src="https://evil.example"></iframe><svg><a onload="bad()">bad</a></svg><form><input name="x"></form><p id="location" style="color:red" onclick="bad()">Safe</p><img src="data:image/svg+xml,bad" onerror="bad()"><a href="java&#x73;cript:bad()">Click</a>');
    expect(html).toContain('Safe');
    expect(html).not.toMatch(/script|style=|onerror|onclick|onload|iframe|<svg|<form|<input|data:image|javascript|id=/i);
  });

  it('preserves encoded literal tag examples without activating them', async () => {
    const html = await sanitizeArticleHtml('<pre>&lt;script&gt;example&lt;/script&gt;</pre>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
  });

  it('handles malformed nesting and foreign namespaces without leaking executables', async () => {
    const html = await sanitizeArticleHtml('<math><mtext><img src=x onerror="bad()"></mtext></math><div><a href="javascript:bad()"><p>Safe</a></div><object data="bad"></object>');
    expect(html).not.toMatch(/onerror|javascript:|<math|<object/i);
    expect(html).toContain('Safe');
  });

  it('only accepts HTTP(S) article and image URLs', () => {
    expect(safeHttpUrl('javascript:bad()')).toBeNull();
    expect(safeHttpUrl('data:text/html,bad')).toBeNull();
    expect(safeHttpUrl('/image', 'https://example.com/article')).toBe('https://example.com/image');
  });
});
