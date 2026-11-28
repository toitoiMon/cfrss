import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../../src/index';
import { setupTestDatabase } from '../setup';
import { encrypt } from '../../src/utils/crypto';
import type { Env } from '../../src/types';

const TEST_ENV: Env = {
  DB: null as unknown as D1Database,
  ENCRYPTION_KEY: 'test-encryption-key-32bytes-long!',
  AUTH_TOKEN: 'test-auth-token',
};

function makeRequest(method: string, path: string, body?: unknown) {
  const init: RequestInit = {
    method,
    headers: {
      Authorization: 'Bearer test-auth-token',
      'Content-Type': 'application/json',
    },
  };
  if (body) {
    init.body = JSON.stringify(body);
  }
  return new Request(`http://localhost${path}`, init);
}

/** Standard non-streaming upstream; browser-facing completion keeps its SSE envelope. */
function sseResponse(chunks: string[]): Response {
  return Response.json({ choices: [{ message: { content: chunks.join('') }, finish_reason: 'stop' }] });
}

async function seedArticleAndConfig(db: D1Database): Promise<string> {
  await db
    .prepare(
      "INSERT OR IGNORE INTO subscriptions (id, url, title) VALUES ('sub-1', 'https://example.com/feed.xml', 'Example')"
    )
    .run();
  await db
    .prepare(
      "INSERT OR REPLACE INTO articles (id, subscription_id, title, summary, content_path, source_url, published_at) VALUES ('art-1', 'sub-1', 'Test Article', '<p>Hello world</p>', '', 'https://example.com/a', datetime('now'))"
    )
    .run();

  const encrypted = await encrypt('sk-test-key', TEST_ENV.ENCRYPTION_KEY);
  await db
    .prepare(
      "INSERT OR REPLACE INTO llm_configs (id, name, base_url, api_key_encrypted, model_name) VALUES ('cfg-1', 'mock', 'https://llm.example.com/v1', ?, 'mock-model')"
    )
    .bind(encrypted)
    .run();
  await db
    .prepare(
      "INSERT OR REPLACE INTO llm_assignments (function_name, llm_config_id) VALUES ('translate', 'cfg-1')"
    )
    .run();
  return 'art-1';
}

describe('POST /api/llm/translate (target languages)', () => {
  beforeEach(async () => {
    TEST_ENV.DB = env.DB;
    await setupTestDatabase(env.DB);
    await env.DB.prepare('DELETE FROM llm_cache').run();
    await env.DB.prepare('DELETE FROM llm_assignments').run();
    await env.DB.prepare('DELETE FROM llm_configs').run();
    await env.DB.prepare("DELETE FROM articles WHERE id = 'art-1'").run();
    await env.DB.prepare("DELETE FROM subscriptions WHERE id = 'sub-1'").run();
    await env.DB.prepare("DELETE FROM config WHERE key = 'language'").run();
    await seedArticleAndConfig(env.DB);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects an unsupported targetLanguage with 400', async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);

    const res = await app.fetch(
      makeRequest('POST', '/api/llm/translate', { articleId: 'art-1', targetLanguage: 'xx' }),
      TEST_ENV
    );
    expect(res.status).toBe(400);
    const body = await res.json() as Record<string, unknown>;
    expect(body.code).toBe('VALIDATION_ERROR');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('streams a translation for targetLanguage=ja and prompts in Japanese', async () => {
    const mockFetch = vi.fn().mockResolvedValue(sseResponse(['["こんにちは"]']));
    vi.stubGlobal('fetch', mockFetch);

    const res = await app.fetch(
      makeRequest('POST', '/api/llm/translate', { articleId: 'art-1', targetLanguage: 'ja' }),
      TEST_ENV
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/event-stream');

    const text = await res.text();
    expect(text).toContain('こんにちは');
    expect(text).toContain('data: [DONE]');

    // The upstream prompt must name the target language and carry the article
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, options] = mockFetch.mock.calls[0] as [string, { body: string }];
    expect(url).toBe('https://llm.example.com/v1/chat/completions');
    const upstreamBody = JSON.parse(options.body);
    expect(upstreamBody.stream).toBe(false);
    expect(upstreamBody.messages[0].content).toContain('Japanese');
    expect(upstreamBody.messages[1].content).toContain('Hello world');

    // Result cached under the language-specific key
    const cached = await env.DB.prepare(
      "SELECT result FROM llm_cache WHERE article_id = 'art-1' AND function_name = 'translate_v3_ja'"
    ).first<{ result: string }>();
    expect(cached?.result).toContain('こんにちは');
  });

  it('serves a repeat request from cache without calling the upstream', async () => {
    const mockFetch = vi.fn().mockResolvedValue(sseResponse(['["bonjour"]']));
    vi.stubGlobal('fetch', mockFetch);

    const first = await app.fetch(
      makeRequest('POST', '/api/llm/translate', { articleId: 'art-1', targetLanguage: 'fr' }),
      TEST_ENV
    );
    await first.text();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const second = await app.fetch(
      makeRequest('POST', '/api/llm/translate', { articleId: 'art-1', targetLanguage: 'fr' }),
      TEST_ENV
    );
    expect(second.status).toBe(200);
    const body = await second.json() as { cached?: boolean; content?: string };
    expect(body.cached).toBe(true);
    expect(body.content).toContain('bonjour');
    expect(mockFetch).toHaveBeenCalledTimes(1); // no additional upstream call
  });

  it('uses distinct cache keys per target language', async () => {
    const mockFetch = vi.fn()
      .mockImplementation(async (_url, options) => {
        const body = JSON.parse((options as { body: string }).body);
        const lang = body.messages[0].content.includes('German') ? 'de' : 'it';
        return sseResponse([JSON.stringify([`lang-${lang}`])]);
      });
    vi.stubGlobal('fetch', mockFetch);

    await (await app.fetch(
      makeRequest('POST', '/api/llm/translate', { articleId: 'art-1', targetLanguage: 'de' }),
      TEST_ENV
    )).text();
    await (await app.fetch(
      makeRequest('POST', '/api/llm/translate', { articleId: 'art-1', targetLanguage: 'it' }),
      TEST_ENV
    )).text();

    expect(mockFetch).toHaveBeenCalledTimes(2);
    const de = await env.DB.prepare(
      "SELECT result FROM llm_cache WHERE function_name = 'translate_v3_de'"
    ).first<{ result: string }>();
    const it_ = await env.DB.prepare(
      "SELECT result FROM llm_cache WHERE function_name = 'translate_v3_it'"
    ).first<{ result: string }>();
    expect(de?.result).toContain('lang-de');
    expect(it_?.result).toContain('lang-it');
  });

  it('falls back to the configured UI language when targetLanguage is omitted', async () => {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO config (key, value, updated_at) VALUES ('language', 'zh', datetime('now'))"
    ).run();
    const mockFetch = vi.fn().mockResolvedValue(sseResponse(['["你好"]']));
    vi.stubGlobal('fetch', mockFetch);

    const res = await app.fetch(
      makeRequest('POST', '/api/llm/translate', { articleId: 'art-1' }),
      TEST_ENV
    );
    await res.text();

    const [url, options] = mockFetch.mock.calls[0] as [string, { body: string }];
    expect(url).toBe('https://llm.example.com/v1/chat/completions');
    const upstreamBody = JSON.parse(options.body);
    expect(upstreamBody.messages[0].content).toContain('Simplified Chinese');
    const cached = await env.DB.prepare(
      "SELECT function_name FROM llm_cache WHERE article_id = 'art-1'"
    ).first<{ function_name: string }>();
    expect(cached?.function_name).toBe('translate_v3_zh');
  });
});

describe('AI completion caching and recovery', () => {
  beforeEach(async () => {
    TEST_ENV.DB = env.DB; await setupTestDatabase(env.DB);
    await env.DB.prepare('DELETE FROM llm_cache').run();
    await seedArticleAndConfig(env.DB);
    await env.DB.prepare("INSERT OR REPLACE INTO llm_assignments (function_name, llm_config_id) VALUES ('summarize', 'cfg-1')").run();
  });
  afterEach(() => vi.unstubAllGlobals());
  async function request(kind = 'translate', extra: Record<string, unknown> = {}) {
    return app.fetch(makeRequest('POST', `/api/llm/${kind}`, { articleId: 'art-1', targetLanguage: 'zh', ...extra }), TEST_ENV);
  }
  it('ignores legacy unverified cache and manual retranslation replaces a valid new cache', async () => {
    await env.DB.prepare("INSERT OR REPLACE INTO llm_cache (id, article_id, function_name, result) VALUES ('old', 'art-1', 'translate_zh', 'old partial')").run();
    const fetch = vi.fn().mockImplementationOnce(async () => sseResponse(['["完整"]']))
      .mockImplementationOnce(async () => sseResponse(['["重新完整"]'])); vi.stubGlobal('fetch', fetch);
    expect(await (await request()).text()).toContain('完整');
    expect(await (await request()).json()).toMatchObject({ cached: true, content: '<p>完整</p>' });
    expect(await (await request('translate', { force: true })).text()).toContain('重新完整');
    expect(await (await request()).json()).toMatchObject({ content: '<p>重新完整</p>' }); expect(fetch).toHaveBeenCalledTimes(2);
    expect(await env.DB.prepare("SELECT result FROM llm_cache WHERE id='old'").first()).toMatchObject({ result: 'old partial' });
  });
  it.each(['length', 'eof', 'invalid'])('never caches %s as success and preserves a previously complete cache after failed retranslation', async mode => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse(['["完整"]'])));
    await (await request()).text();
    const body = mode === 'length'
      ? JSON.stringify({ choices: [{ message: { content: 'partial' }, finish_reason: 'length' }] })
      : mode === 'eof' ? 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n' : await sseResponse(['not json']).text();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
    const text = await (await request('translate', { force: true })).text();
    expect(text).toContain('"error"'); expect(text).not.toContain('[DONE]');
    expect(await (await request()).json()).toMatchObject({ content: '<p>完整</p>' });
    await env.DB.prepare("DELETE FROM llm_cache WHERE function_name='translate_v3_zh'").run();
    await (await request()).text();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM llm_cache WHERE function_name='translate_v3_zh'").first()).toMatchObject({ n: 0 });
  });
  it('uses Chinese summary prompts regardless UI language, explicit budget, fence removal and sanitization', async () => {
    await env.DB.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('language', 'en')").run();
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => sseResponse(['```html\n<p onclick="bad()">中文摘要<script>bad()</script><img src="https://example.com/generated-beacon"><a href="https://example.com/unrequested"></a></p>\n```'])); vi.stubGlobal('fetch', fetch);
    const text = await (await request('summarize')).text();
    expect(text).toContain('中文摘要'); expect(text).not.toContain('```'); expect(text).not.toContain('<script'); expect(text).not.toContain('onclick'); expect(text).not.toContain('<img'); expect(text).not.toContain('href=');
    const input = JSON.parse(fetch.mock.calls[0][1].body as string); expect(input.messages[0].content).toContain('简体中文'); expect(input.max_tokens).toBeGreaterThan(500);
    const cache = await env.DB.prepare("SELECT result FROM llm_cache WHERE function_name='summarize_v3_zh'").first<{ result: string }>(); expect(cache?.result).toBe('<p>中文摘要</p>');
    const article = await env.DB.prepare("SELECT title, summary FROM articles WHERE id='art-1'").first(); expect(article).toMatchObject({ title: 'Test Article', summary: '<p>Hello world</p>' });
  });
  it('does not cache a truncated summary', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ choices: [{ message: { content: '摘要半句' }, finish_reason: 'length' }] })));
    expect(await (await request('summarize')).text()).toContain('LLM_OUTPUT_TRUNCATED');
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM llm_cache WHERE function_name='summarize_v3_zh'").first()).toMatchObject({ n: 0 });
  });
});

describe('long article completion gate', () => {
  beforeEach(async () => { TEST_ENV.DB = env.DB; await setupTestDatabase(env.DB); await env.DB.prepare('DELETE FROM llm_cache').run(); await seedArticleAndConfig(env.DB); });
  afterEach(() => vi.unstubAllGlobals());
  it('caches the entire ordered long article only after all sequential batches finish', async () => {
    const html = '<h1>Original heading</h1>' + Array.from({ length: 7 }, (_, i) => `<p>Paragraph ${i}. ${'Bonjour été. '.repeat(70)}</p>`).join('') + '<p>LAST SENTENCE</p>';
    await env.DB.prepare("UPDATE articles SET summary=? WHERE id='art-1'").bind(html).run();
    const fetch = vi.fn(async (_url, init) => sseResponse([JSON.stringify(JSON.parse(JSON.parse(init.body).messages[1].content))])); vi.stubGlobal('fetch', fetch);
    const res = await app.fetch(makeRequest('POST', '/api/llm/translate', { articleId: 'art-1', targetLanguage: 'zh' }), TEST_ENV);
    const text = await res.text(); expect(text).toContain('LAST SENTENCE'); expect(text).toContain('[DONE]'); expect(fetch.mock.calls.length).toBeGreaterThan(1);
    const cache = await env.DB.prepare("SELECT result FROM llm_cache WHERE function_name='translate_v3_zh'").first<{ result: string }>();
    expect(cache?.result).toBe(html);
  });
  it('does not translate or cache a summary when the expected full archive cannot be loaded', async () => {
    await env.DB.prepare("UPDATE articles SET content_path='unavailable-full-article.json' WHERE id='art-1'").run();
    // Deliberately no GitHub configuration; no credential lookup or network call.
    await env.DB.prepare("DELETE FROM config WHERE key LIKE 'github_%'").run();
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    const res = await app.fetch(makeRequest('POST', '/api/llm/translate', { articleId: 'art-1' }), TEST_ENV);
    expect(await res.text()).toContain('LLM_ARTICLE_UNAVAILABLE'); expect(fetch).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) n FROM llm_cache').first()).toMatchObject({ n: 0 });
  });
});


describe('AI route resource refusal before provider calls', () => {
  beforeEach(async () => {
    TEST_ENV.DB=env.DB;await setupTestDatabase(env.DB);await env.DB.prepare('DELETE FROM llm_cache').run();
    await seedArticleAndConfig(env.DB);
    await env.DB.prepare("INSERT OR REPLACE INTO llm_assignments(function_name,llm_config_id) VALUES('summarize','cfg-1')").run();
  });
  afterEach(()=>vi.unstubAllGlobals());
  it.each([['translate','<p>'+'a'.repeat(8001)+'</p>'],['translate',Array(129).fill('<p>a</p>').join('')],['summarize','<p>'+'a'.repeat(64001)+'</p>']])('refuses oversized %s without spending quota or caching a prefix',async(kind,html)=>{
    await env.DB.prepare("UPDATE articles SET summary=?,content_path='' WHERE id='art-1'").bind(html).run();
    const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
    const response=await app.fetch(makeRequest('POST',`/api/llm/${kind}`,{articleId:'art-1',targetLanguage:'zh'}),TEST_ENV);
    expect(await response.text()).toContain('LLM_ARTICLE_TOO_LONG');expect(fetch).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM llm_cache').first()).toMatchObject({n:0});
  });
  it('bounds archive response before decoding and never calls the model for an oversized envelope',async()=>{
    await env.DB.prepare("UPDATE articles SET content_path='articles/synthetic.json' WHERE id='art-1'").run();
    const encrypted=await encrypt('offline-test-archive',TEST_ENV.ENCRYPTION_KEY);
    await env.DB.batch([['github_repo_owner','synthetic'],['github_repo_name','synthetic'],['github_token_encrypted',encrypted]].map(([key,value])=>env.DB.prepare('INSERT OR REPLACE INTO config(key,value) VALUES(?,?)').bind(key,value)));
    const fetch=vi.fn(async()=>new Response('x'.repeat(131073)));vi.stubGlobal('fetch',fetch);
    const response=await app.fetch(makeRequest('POST','/api/llm/translate',{articleId:'art-1',targetLanguage:'zh'}),TEST_ENV);
    expect(await response.text()).toContain('LLM_ARTICLE_TOO_LONG');expect(fetch).toHaveBeenCalledTimes(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM llm_cache').first()).toMatchObject({n:0});
  });
});
