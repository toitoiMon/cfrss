/** Sanitize feed/stored article HTML at the API and archive boundaries.
 * Uses the Worker's native HTML parser, not regular expressions over HTML.
 * No scripts, styling, embeds, forms, foreign namespaces or event attributes.
 */
const ALLOWED_TAGS = new Set(('article section header footer p div span br hr h1 h2 h3 h4 h5 h6 '
  + 'strong em b i u s del sub sup blockquote pre code ul ol li dl dt dd a img '
  + 'figure figcaption table thead tbody tfoot tr th td caption colgroup col details summary time').split(' '));
const DROP_CONTENT = new Set(('script style iframe object embed svg math template form input button '
  + 'textarea select option link meta base noscript xmp plaintext').split(' '));
const ATTRIBUTES: Record<string, string[]> = {
  a: ['href'], img: ['src', 'alt', 'width', 'height'],
  td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan', 'scope'],
  ol: ['start', 'type'], li: ['value'], time: ['datetime'], col: ['span'],
};

export function safeHttpUrl(value: string, baseUrl?: string): string | null {
  try {
    const url = baseUrl ? new URL(value, baseUrl) : new URL(value);
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch { return null; }
}

export async function sanitizeArticleHtml(html: string, baseUrl?: string): Promise<string> {
  if (!html || !html.includes('<')) return html;
  const rewriter = new HTMLRewriter().on('*', {
    element(element) {
      const tag = element.tagName.toLowerCase();
      if (DROP_CONTENT.has(tag) || element.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
        element.remove();
        return;
      }
      if (!ALLOWED_TAGS.has(tag)) {
        element.removeAndKeepContent();
        return;
      }
      const allowed = new Set(['title', 'lang', 'dir', ...(ATTRIBUTES[tag] ?? [])]);
      for (const [name, value] of Array.from(element.attributes as unknown as Iterable<[string, string]>)) {
        if (!allowed.has(name.toLowerCase())) {
          element.removeAttribute(name);
          continue;
        }
        if (name.toLowerCase() === 'href' || name.toLowerCase() === 'src') {
          const url = safeHttpUrl(value, baseUrl);
          if (url) element.setAttribute(name, url);
          else element.removeAttribute(name);
        }
      }
      if (tag === 'a') element.setAttribute('rel', 'noopener noreferrer');
    },
  }).onDocument({ comments(comment) { comment.remove(); } });
  return rewriter.transform(new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })).text();
}
