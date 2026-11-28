import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { setupTestDatabase } from '../setup';
import { encrypt } from '../../src/utils/crypto';
import { generateDigest, getDailyDigest } from '../../src/services/daily-digest';
import { renderMarkdown } from '../../src/client/services/markdown';
import type { Article } from '../../src/types';
const enc = 'offline-test-encryption';
const articles: Article[] = [
  { id: 'one', subscriptionId: 's', title: 'Paris [édition] (été) *actualité*', sourceUrl: 'https://example.com/news_(été)?x=one_two&y=3', summary: 'Article français', isRead: false },
  { id: 'two', subscriptionId: 's', title: 'Second', sourceUrl: 'https://example.com/second', summary: 'Another article', isRead: false },
] as Article[];
function response(reason = 'stop', result: unknown = { overview: '中文概述 Paris。', items: [{ id: 'two', theme: '生活', takeaway: '第二篇要点。' }, { id: 'one', theme: '文化', takeaway: '第一篇要点。' }] }) {
  return Response.json({ choices: [{ message: { content: '```json\n' + JSON.stringify(result) + '\n```' }, finish_reason: reason }] });
}
beforeEach(async () => {
  await setupTestDatabase(env.DB); await env.DB.prepare('DELETE FROM daily_digests').run();
  const key = await encrypt('offline-test-provider', enc);
  await env.DB.prepare("INSERT OR REPLACE INTO llm_configs(id,name,base_url,api_key_encrypted,model_name) VALUES('phase3','mock','https://llm.example/v1',?,'compatible')").bind(key).run();
  await env.DB.prepare("INSERT OR REPLACE INTO llm_assignments(function_name,llm_config_id) VALUES('summarize','phase3')").run();
});
afterEach(() => vi.unstubAllGlobals());
it('generates a complete Chinese digest with original titles and exact program-built links, then uses valid cache', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => response()); vi.stubGlobal('fetch', fetch);
  const result = await generateDigest(env.DB, enc, articles, '2026-11-28');
  const input = JSON.parse(fetch.mock.calls[0][1].body as string);
  expect(input.messages[0].content).toContain('简体中文'); expect(input.max_tokens).toBe(832);
  const html = renderMarkdown(result.content);
  expect(html).toContain('Paris [édition] (été) *actualité*');
  expect(html).toContain('<h3>文化</h3>'); expect(html).toContain('<h3>生活</h3>');
  expect(html).toContain('href="https://example.com/news_%28%C3%A9t%C3%A9%29?x=one_two&amp;y=3"');
  expect(html).toContain('href="https://example.com/second"'); expect(html).not.toContain('```');
  expect(result.content.indexOf('第一篇')).toBeLessThan(result.content.indexOf('第二篇'));
  expect(await generateDigest(env.DB, enc, [], '2026-11-28')).toEqual(result); expect(fetch).toHaveBeenCalledTimes(1);
});
it.each(['length', 'eof', 'missing-item'])('does not cache %s; permits a later manual generation', async mode => {
  const fetch = vi.fn(async () => mode === 'eof' ? new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')
    : mode === 'missing-item' ? response('stop', { overview: '中文', items: [{ id: 'one', takeaway: '要点' }] }) : response('length'));
  vi.stubGlobal('fetch', fetch);
  await expect(generateDigest(env.DB, enc, articles, '2026-11-28')).rejects.toThrow(); expect(await getDailyDigest(env.DB, '2026-11-28')).toBeNull(); expect(fetch).toHaveBeenCalledTimes(1);
  vi.stubGlobal('fetch', vi.fn(async () => response()));
  expect((await generateDigest(env.DB, enc, articles, '2026-11-28')).articleCount).toBe(2);
});
it('ignores legacy unverified digest cache and regenerates only on an explicit generation call', async () => {
  await env.DB.prepare("INSERT INTO daily_digests(date,content,article_count,generated_at) VALUES('2026-11-28','legacy partial',2,'now')").run();
  const fetch = vi.fn(async () => response()); vi.stubGlobal('fetch', fetch);
  expect(await getDailyDigest(env.DB, '2026-11-28')).toBeNull(); expect(fetch).not.toHaveBeenCalled();
  expect((await generateDigest(env.DB, enc, articles, '2026-11-28')).content).toContain('中文'); expect(fetch).toHaveBeenCalledTimes(1);
  expect(await env.DB.prepare("SELECT content FROM daily_digests WHERE date='2026-11-28'").first()).toMatchObject({ content: 'legacy partial' });
  const verified = await env.DB.prepare("SELECT content FROM daily_digests WHERE date='v3:2026-11-28'").first<{ content: string }>();
  expect(verified?.content).toContain('中文'); expect(verified?.content).not.toContain('\"version\"');
});
it('coalesces concurrent manual digest requests within one Worker instance', async () => {
  const fetch = vi.fn(async () => response()); vi.stubGlobal('fetch', fetch);
  const results = await Promise.all([generateDigest(env.DB, enc, articles, '2026-11-28'), generateDigest(env.DB, enc, articles, '2026-11-28')]);
  expect(results[0]).toEqual(results[1]); expect(fetch).toHaveBeenCalledTimes(1);
});
it('renders only HTTP(S) Markdown links and never executes model HTML', () => {
  const html = renderMarkdown('[x](javascript:alert) [y](data:text/html,test) <img src=x onerror=bad()> [safe](https://example.com/a_b)');
  expect(html).not.toContain('href="javascript:'); expect(html).not.toContain('href="data:'); expect(html).not.toContain('<img'); expect(html).toContain('href="https://example.com/a_b"');
});

it.each(['count','metadata','summary'])('rejects excess digest %s before contacting the provider',async mode=>{
  const input=mode==='count'?Array(21).fill(articles[0]):mode==='metadata'?[{...articles[0],title:'a'.repeat(513)}]:[{...articles[0],summary:'a'.repeat(64001)}];
  const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
  await expect(generateDigest(env.DB,enc,input,'2026-11-28')).rejects.toThrow('LLM_ARTICLE_TOO_LONG');
  expect(fetch).not.toHaveBeenCalled();expect(await getDailyDigest(env.DB,'2026-11-28')).toBeNull();
});
it('uses bounded digest excerpts without modifying stored source summaries',async()=>{
  const {selectDigestArticles}=await import('../../src/services/daily-digest');
  await env.DB.prepare("INSERT OR IGNORE INTO subscriptions(id,url,title) VALUES('digest-size','https://example.com/digest','Feed')").run();
  await env.DB.prepare("INSERT OR REPLACE INTO articles(id,subscription_id,title,summary,source_url,content_path,published_at) VALUES('digest-size','digest-size','Title',?,'https://example.com/a','',datetime('now'))").bind('x'.repeat(10000)).run();
  const selected=await selectDigestArticles(env.DB,new Date(Date.now()-86400000).toISOString());
  expect(selected.find(a=>a.id==='digest-size')?.summary).toHaveLength(2400);
  expect(await env.DB.prepare("SELECT length(summary) AS n FROM articles WHERE id='digest-size'").first()).toMatchObject({n:10000});
});

it('handles bounded malformed digest excerpts without repeated scans or changing original titles',async()=>{
  const fetch=vi.fn(async()=>response());vi.stubGlobal('fetch',fetch);
  const input=articles.map(a=>({...a,summary:'<a'.repeat(1200)}));
  expect((await generateDigest(env.DB,enc,input,'2026-11-28')).content).toContain('中文');
  expect(fetch).toHaveBeenCalledTimes(1);
});
