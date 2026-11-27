import type { Context } from 'hono';
import type { Env } from '../types';
import { EudicError, validateEudicText, withEudic } from '../services/eudic';

type C = Context<{ Bindings: Env }>;
/** All routes inherit the existing reader auth middleware. Never proxy raw errors. */
async function respond(c: C, action: () => Promise<unknown>): Promise<Response> {
  c.header('Cache-Control', 'no-store');
  try { return c.json(await action()); }
  catch (error) {
    const safe = error instanceof EudicError ? error : new EudicError('EUDIC_UNAVAILABLE', '法语助手暂时不可用，请稍后手动重试。', 503);
    if (safe.retryAfter) c.header('Retry-After', String(safe.retryAfter));
    return c.json({ code: safe.code, message: safe.message, retryable: false,
      ...(safe.retryAfter ? { details: { retryAfter: safe.retryAfter } } : {}) }, safe.status as 400 | 409 | 429 | 500 | 502 | 503 | 504);
  }
}

export const handleEudicCategories = (c: C) => respond(c, () => withEudic(c.env, async (s) => ({ categories: await s.categories() })));
export const handleEudicWord = (c: C) => respond(c, async () => {
  const word = validateEudicText(c.req.query('word'), 200, '单词');
  return withEudic(c.env, async (s) => ({ word: await s.find(word) }));
});
export const handleEudicWords = (c: C) => respond(c, async () => {
  const categoryId = validateEudicText(c.req.query('categoryId'), 100, '生词本');
  const rawPage = c.req.query('page') ?? '0';
  if (!/^\d{1,2}$/.test(rawPage) || Number(rawPage) > 50) throw new EudicError('EUDIC_INVALID_INPUT', '页码须为 0 至 50。', 400);
  return withEudic(c.env, async (s) => ({ words: await s.words(categoryId, Number(rawPage)), page: Number(rawPage), pageSize: 20 }));
});
export const handleEudicAddWord = (c: C) => respond(c, async () => {
  if (Number(c.req.header('Content-Length')) > 24_000) throw new EudicError('EUDIC_INVALID_INPUT', '请求内容过长。', 400);
  let body: Record<string, unknown>;
  try {
    const reader = c.req.raw.body?.getReader();
    if (!reader) throw new Error();
    const decoder = new TextDecoder();
    let text = '';
    let size = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 24_000) { await reader.cancel(); throw new Error(); }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    if (text.length > 8000) throw new Error();
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    body = parsed as Record<string, unknown>;
  } catch { throw new EudicError('EUDIC_INVALID_INPUT', '请填写单词、阅读原句和目标生词本。', 400); }
  // Only allowlisted fields reach the upstream. No note, star or auth overrides.
  const input = {
    word: validateEudicText(body.word, 200, '单词'),
    categoryId: validateEudicText(body.categoryId, 100, '生词本'),
    contextLine: validateEudicText(body.contextLine, 4000, '阅读原句'),
  };
  return withEudic(c.env, (s) => s.add(input));
});
