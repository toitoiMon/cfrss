import type { Context } from 'hono';
import type { Env } from '../types';
import { MT_LIMITS, TranslationError, translateSegments, validTranslations, type TranslationProvider } from '../services/machine-translation';
const active = new Set<string>();
const recent = new Map<string, number[]>();
/** Authenticated, plain-text translation of the content actually visible locally.
 * No input HTML is rendered or written into canonical articles/archives.
 * Cache keys bind provider, full/summary scope AND exact input hash.
 */
export async function handleTranslation(c: Context<{
    Bindings: Env;
}>): Promise<Response> {
    c.header('Cache-Control', 'no-store');
    try {
        const reader = c.req.raw.body?.getReader();
        if (!reader)
            throw new TranslationError('MT_INVALID_INPUT', 400);
        let text = '', bytes = 0, chunks = 0;
        const decoder = new TextDecoder();
        while (true) {
            const { value, done } = await reader.read();
            if (done)
                break;
            bytes += value.byteLength;
            if (bytes > 32768 || ++chunks > 128) {
                await reader.cancel();
                throw new TranslationError('MT_INPUT_LIMIT', 413);
            }
            text += decoder.decode(value, { stream: true });
        }
        let body: {
            articleId?: unknown;
            texts?: unknown;
            scope?: unknown;
            provider?: unknown;
            sourceLanguage?: unknown;
            force?: unknown;
            probe?: unknown;
        };
        try {
            body = JSON.parse(text + decoder.decode());
        }
        catch {
            throw new TranslationError('MT_INVALID_INPUT', 400);
        }
        const batchText = body?.provider === 'azure' ? MT_LIMITS.text : MT_LIMITS.batchText;
        const batchNodes = body?.provider === 'azure' ? MT_LIMITS.nodes : MT_LIMITS.batchNodes;
        if (!body || typeof body !== 'object' || typeof body.articleId !== 'string' || body.articleId.length > 128
            || !['full', 'summary', 'meaning'].includes(String(body.scope)) || !['legacy', 'azure', 'cloudflare'].includes(String(body.provider))
            || !Array.isArray(body.texts) || !body.texts.length || body.texts.length > batchNodes
            || body.texts.some(t => typeof t !== 'string' || !t.trim() || t.length > batchText)
            || body.texts.reduce((n, t) => n + t.length, 0) > batchText
            || body.sourceLanguage !== undefined && !['fr', 'ja', 'es', 'pt', 'en'].includes(String(body.sourceLanguage))
            || body.force !== undefined && typeof body.force !== 'boolean' || body.probe !== undefined && typeof body.probe !== 'boolean')
            throw new TranslationError('MT_INVALID_INPUT', 400);
        const provider = body.provider as TranslationProvider, texts = body.texts as string[];
        if (provider === 'cloudflare' && !body.probe)
            throw new TranslationError('MT_PROBE_ONLY', 400);
        if (body.scope === 'meaning' && (provider !== 'azure' || texts.length > 2 || texts.join('').length > 1000))
            throw new TranslationError('MT_INVALID_INPUT', 400);
        const article = await c.env.DB.prepare('SELECT id FROM articles WHERE id = ?').bind(body.articleId).first();
        if (!article)
            throw new TranslationError('MT_ARTICLE_NOT_FOUND', 404);
        const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([texts, body.sourceLanguage || 'auto']))))).map(n => n.toString(16).padStart(2, '0')).join('');
        const functionName = `mt1_${provider}_${body.scope}_${hash}`;
        if (!body.force && !body.probe) {
            const cached = await c.env.DB.prepare('SELECT result FROM llm_cache WHERE article_id=? AND function_name=?').bind(body.articleId, functionName).first<{
                result: string;
            }>();
            if (cached) {
                try {
                    return c.json({ texts: validTranslations(JSON.parse(cached.result), texts.length), cached: true, complete: true, scope: body.scope });
                }
                catch { /* Invalid cache must be regenerated. */ }
            }
        }
        // A small per-isolate guard supplements user-driven invocation; no queue or migration.
        const gate = c.req.header('X-Device-Id')?.slice(0, 64) || 'reader';
        const now = Date.now();
        const calls = (recent.get(gate) || []).filter(time => time > now - 60000);
        if (active.has(gate))
            throw new TranslationError('MT_BUSY', 409);
        if (calls.length >= 12)
            throw new TranslationError('MT_RATE_LIMITED', 429);
        if (!recent.has(gate) && recent.size >= 100)
            recent.delete(recent.keys().next().value!);
        recent.set(gate, [...calls, now]);
        active.add(gate);
        try {
            const output = await translateSegments(c.env, provider, texts, body.sourceLanguage as string | undefined, c.req.raw.signal);
            if (!body.probe) {
                // Retain at most eight bounded batches per article. These are never
                // written into canonical articles or GitHub archive content.
                await c.env.DB.prepare("INSERT OR REPLACE INTO llm_cache (id,article_id,function_name,result,created_at) VALUES (?,?,?,?,datetime('now'))")
                    .bind(crypto.randomUUID(), body.articleId, functionName, JSON.stringify(output)).run();
                await c.env.DB.prepare("DELETE FROM llm_cache WHERE article_id=? AND function_name LIKE 'mt1_%' AND id NOT IN (SELECT id FROM llm_cache WHERE article_id=? AND function_name LIKE 'mt1_%' ORDER BY created_at DESC, rowid DESC LIMIT 8)").bind(body.articleId, body.articleId).run();
            }
            return c.json({ texts: output, cached: false, complete: !body.probe, scope: body.scope, probe: !!body.probe });
        }
        finally {
            active.delete(gate);
        }
    }
    catch (error) {
        const safe = error instanceof TranslationError ? error : new TranslationError('MT_PROCESSING_ERROR');
        return c.json({ code: safe.code, message: '翻译未完成，原文仍可阅读。', retryable: false }, safe.status as 400 | 404 | 409 | 413 | 429 | 502 | 503);
    }
}
